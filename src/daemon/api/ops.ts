import YAML from "yaml";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, unlink, mkdir } from "node:fs/promises";
import { readFileSync, statSync, existsSync, readdirSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { homedir } from "node:os";
import { join, resolve, sep, isAbsolute, relative, dirname, basename, extname } from "node:path";
import { resolveSource, resolveSourceSync, stripFrontmatter, sectionBody } from "../../core/files/source.js";
import {
  parseArtifacts,
  parseChecks,
  parseMarkdown,
  serializeMarkdown,
  emitFrontmatter,
  parseDocFile,
  setSection,
  getSection,
} from "../../core/files/markdown.js";
import { itemSectionsWithArchive } from "../../core/files/prune.js";
import { isArchivePointerLine } from "../../core/files/records.js";
import { scanSecrets, redactSecrets } from "../../core/files/secrets.js";
import { normalizeSpeakerLines, transcriptToMarkdown } from "../../core/files/transcript.js";
import {
  normalizeDomain,
  normalizeDomains,
  domainColor,
  rankDomains,
  type DomainDef,
} from "../../core/domains/domains.js";
import { parseItemRef, parseTargetRef, allocateId, normPath, compareIds, isItemId } from "../../core/address/refs.js";
import {
  conversationTitle,
  looksLikeEml,
  mailParticipants,
  mailTranscript,
  mboxThreads,
  parseEml,
  type MailAddress,
  type MailMessage,
} from "../../core/files/conversations.js";
import { documentGlobDir } from "../../core/files/documents.js";
import { targetsOverlap } from "../../core/claims/claims.js";
import { depSatisfied, isProblemItem, type IndexedItem } from "../../core/index/index.js";
import {
  acceptingFolderSet,
  folderSetKey,
  resolveFolderSet,
  type FolderNode,
} from "../../core/index/folders.js";
import { featureQuality } from "../../core/index/feature.js";

/** `brief <id> more=transcript` page size, in lines (TE-0158). */
export const TRANSCRIPT_PAGE_LINES = 200;

/** TE-0527: the folder selectors query and search share. */
export interface FolderFilter {
  /** exact folder id; `sub: true` widens it to the folder's whole subtree */
  folder?: string;
  sub?: boolean;
  /** folder-set reference — `<set>` when unambiguous, or `<pack>:<set>` */
  set?: string;
  /** true = set-root items only; false = items inside a folder only */
  unfiled?: boolean;
}

interface FolderSelector {
  active: boolean;
  folder?: string;
  subtree: Set<string>;
  set?: string;
  unfiled?: boolean;
}
import { parseTouches, touchesOverlap, type Touch } from "../../core/index/overlap.js";
import { buildCodeMap, type CodeMap } from "../../core/graphify/codemap.js";
import {
  evidenceCommits,
  fileMatches,
  historyRow,
  touchMatches,
  type HistoryQuery,
  type HistoryRow,
} from "../../core/index/history.js";
import {
  searchDocs,
  searchDocsMatched,
  type SearchDoc,
  type SearchHit,
  type SearchMatch,
} from "../../core/index/search.js";
import type { Clock } from "../../core/clock/clock.js";
import {
  freshness,
  observedAgeMs,
  observedMaxAgeMs,
  type Freshness,
} from "../../core/observed/observed.js";
import {
  LessonShownStore,
  lessonRefsShown,
  lessonShownKey,
  lessonShownRef,
} from "../../core/observed/lesson_shown.js";
import {
  findView,
  initialStatusOf,
  loadPack,
  loadWorkspacePacks,
  observedSpec,
  packScreenFile,
  flagOf,
  phaseOf,
  phaseStatus,
  renderView,
  taskFolderOf,
  unknownViewError,
  type Pack,
  type FieldSpec,
  type PackRelation,
  type ViewAnswer,
} from "../../core/pack/index.js";
import {
  edgeRef,
  keyValues,
  metaRefs,
  relationEdgeEntries,
  shapeAllowed,
  targetAllowed,
} from "../../core/model/refs.js";
import {
  DEFAULT_ITEM_LAYOUT,
  KERNEL_PHASES,
  DISCUSSION_SECTIONS,
  KERNEL_NODE_SECTIONS,
  STATUS_FLAGS,
  type LayoutEntrySpec,
  type LayoutSectionSpec,
} from "../../core/pack/schema.js";
import { kindOf } from "../../core/files/template.js";
import {
  AWAIT_STATUS,
  CLAIMABLE_TYPES,
  DEFAULT_TYPE,
  DEPENDENCY_ACCEPTANCE_STATUSES,
  DEPENDS_FIELD,
  DISCUSSION_TYPE,
  DONE_STATUS,
  DRAFT_STATUS,
  DROPPED_STATUS,
  FEATURE_TYPE,
  FOUND_BY_FIELD,
  HOLD_ACTION,
  IDEA_TYPE,
  PASSED_TEXT,
  PROGRESS_STATUS,
  PROMO_PENDING,
  PROBLEM_TYPE,
  READY_STATUS,
  REVIEW_ACTION,
  REVIEW_RECORD,
  REVIEW_STATUS,
  TOUCHES_FIELD,
  TOUCH_HOLD_MODE,
  UNBLOCK_DONE,
  UNBLOCK_EARLY,
  isContainerType,
  isProblemType,
  isSourceType,
  isTerminal,
  type FeatureStatus,
  type FindingState,
  type UnblocksOn,
} from "../pack.js";
import { JobStore } from "../../core/ops/job.js";
import { renderGraphData, renderMermaid, type MermaidOpts } from "../../core/mermaid/mermaid.js";
import {
  MAX_AI_BOUNCES,
  availableActions,
  dueAutoTransition,
  dueRepeat,
  dueSpawn,
  spawnSkipDates,
  type Action,
  type Actor,
  type AppLinkVerdict,
} from "../../core/state/machine.js";
import { APPS_PACK, layoutDefaultWidget, parseToType, standingNode, typeSpec } from "../../core/pack/load.js";
import { mayTakeClaim } from "../../core/claims/takeover.js";
import {
  actorOfSession,
  type Actor as KernelActor,
  type Liveness,
} from "../../core/model/actor.js";
import {
  admit,
  batchMembershipsFromBatches,
  matchesBatchSearchClauses,
  matchesDispatchFilter,
  parseDispatchFilter,
  splitBatchSearchQuery,
  type AdmissionContext,
  type Mode,
  type RunItem,
  type RunItemBatchMembership,
  type WaitState,
} from "../../core/dispatch/selector.js";
import type { ReviewerConflict } from "../../core/dispatch/reviewer-conflicts.js";
import { isAutomaticItemBlock } from "../../core/dispatch/item-block.js";
import { selectionMatchesReviewerSession } from "../../core/model/reviewer-selection.js";
import { MandateBook } from "../mandate/mandates.js";
import { BatchBook } from "../batch/batches.js";
import {
  BATCH_ACTION_REMOVE,
  BATCH_KIND_GROWN,
  type Batch,
  type BatchMember,
  type BatchProposal,
} from "../../core/batch/batch.js";
import { batchNightScopeUsesOpenBatch } from "../batch/night.js";
import {
  buildBatchReport,
  type BatchReport,
  type BatchReportItem,
} from "../batch/report.js";
import {
  planExclusiveStewardAmend,
  type ExclusiveMove,
  type ExclusiveRefusal,
  type ExclusiveSteward,
} from "../mandate/exclusive.js";
import {
  MANDATE_ESCALATE_ALL,
  mandateBudgetBreach,
  mandatePowerList,
  mandateRefusal,
  type Mandate,
  type MandateBudget,
  type MandatePower,
  type MandateStop,
} from "../../core/mandate/mandate.js";
import {
  AUTONOMY_LEVELS,
  effectivePolicy,
  Policy,
  REVIEW_DEPTHS,
  type AutonomyLevel,
  type EffectivePolicy,
  type ReviewDepth,
} from "../../core/policy/policy.js";
import type { Claim } from "../../core/model/claim.js";
import { modelFamily } from "../../core/model/model-family.js";
import type { ItemMetrics } from "../../core/metrics/metrics.js";
import type { SessionProtocolUsage } from "../../core/metrics/protocol.js";
import {
  crossCuttingMark,
  StarColor,
  tierRank,
  TIERS,
  type Check,
  type ItemMeta,
  type Section,
  type Tier,
  type ReviewFinding,
  type ReviewerSelection,
  VerifyFile,
  type VerifyResult,
  type Status,
  type SubmitCost,
  metaTitleText,
  type Artifact,
} from "../../core/model/item.js";
import {
  ClaimRefusedError,
  ConflictError,
  ForbiddenError,
  InvalidError,
  InvalidTransitionError,
  NotFoundError,
  TeError,
  ValidationError,
} from "../../core/model/errors.js";
import {
  parseDuration,
  RunConfig,
  WorkspaceConfig,
  type AutoAcceptRule,
} from "../../core/model/workspace.js";
import {
  appendLesson,
  appendLessonCorrection,
  appendLessonSelector,
  LESSON_KINDS,
  LESSON_SCOPE_AXES,
  lessonBodyRest,
  lessonCandidateCounts,
  lessonEntries,
  lessonKey,
  lessonRecordVersion,
  lessonRecords,
  lessonRetiredOf,
  lessonSelectorInput,
  lessonSelectorSuffix,
  lessonSimilarity,
  lessonTextOf,
  liveLessonEntries,
  liveLessonLine,
  liveLessons,
  memoryTextKey,
  mergePendingLessonRepeat,
  noteLessonSighting,
  parseLessonScope,
  parseLessonSelector,
  parseRuleRef,
  pendingLesson,
  pendingLessons,
  readLessons,
  readLessonSightings,
  recordPendingLesson,
  removeLesson,
  retireLesson,
  RULE_KIND,
  ruleEntries,
  ruleEntriesSync,
  settleLessonSighting,
  settlePendingLesson,
  TEAM_LESSON_DOMAIN,
  touchPendingLesson,
  updateLesson,
  updatePendingLessonText,
  type LessonSelector,
  type LessonScope,
  type PendingLesson,
} from "../../core/files/lessons.js";
import {
  appendCorrectionToDoc,
  correctionBody,
  liveBody,
  liveDecisionTitle,
  liveRecords,
  appendRecord,
  provenanceParts,
  recordOfDecision,
  recordTrailer,
  recordView,
  sectionRecords,
  streamOfSection,
  streamSpec,
  stripTrailer,
} from "../../core/files/records.js";
import {
  appPolicyKeys,
  memoryBlockLines,
  memoryIdentityOf,
  policyBriefLine,
  rankContext,
  scopeMatches,
  scopeTargetOfIdentity,
  workspaceDefaultPolicy,
  workspaceSkillNames,
  CONTEXT_TIER,
  type AppPolicyGroups,
  type ContextCandidate,
  type MemoryIdentity,
  type MemoryMatchConfig,
  type ClaimServedRule,
  type ScopeTarget,
  type ServedRule,
  type SessionMemory,
} from "../../core/index/context.js";
import { effectivePolicy as foldPolicy } from "../../core/policy/policy.js";
import { skillLinkTarget, syncWorkspaceSkillLinks } from "../../core/skills/links.js";
import { whyLines, type WhyView } from "../../core/index/why.js";
import type { Record as KernelRecord } from "../../core/model/record.js";
import { readRepoContext, writeRepoContext } from "../../core/files/repo-context.js";
import { git, isRepo, revParse, commitFiles as gitCommitFiles } from "../../resources/git/git.js";
import { findGraphify, graphifyLookup, hasGraph } from "../effects/graphify.js";
import {
  changedFileSymbols,
  expandTouchSeeds,
  impactedOutsideScope,
  normGraphPath,
} from "../../core/graphify/impact.js";
import {
  conflictingDecisionIds,
  defaultWebDir,
  prefixFindings,
  itemLinkFindings,
  folderReferenceFindings,
  claimFindings,
  itemTargetFindings,
  cardinalityFindings,
  shapeFindings,
  typeFieldFindings,
  dateFieldFindings,
  resolveFindings,
  decisionAppsFindings,
  appDomainFindings,
  appSkillFindings,
  appLinkFindings,
  appOwnerFindings,
  twinItemFindings,
  fileReferenceFindings,
  simpleFindings,
  claimOverlapFindings,
  workspaceFindings,
  validationNodesOf,
  scanCtx,
  folderSignature,
  type Finding,
  type ScanCtx,
  type ValidateOpts,
} from "../../core/validate/validate.js";
import { validationRuleFindings } from "../../core/validate/rules.js";
import { directorySignature } from "../../core/ops/doccache.js";
import {
  appOwnerOf,
  foreignOnlyTouchesText,
  knownAppNames,
  loadApps,
  scopeAppNames,
  ownershipOfResolution,
} from "../../core/ops/apps.js";
import { resolveAppDoc } from "../../core/ops/facts.js";
import { resultNode } from "../../core/verify/results.js";
import { loadPlaybooks, playbookFindings } from "../../core/ops/playbook.js";
import {
  loadMachines,
  machineFindings,
  targetMachineFindings,
  kebab,
} from "../../core/ops/machine.js";
import { envFindings, loadEnvs } from "../../core/ops/env.js";
import { loadUnits, unitFindings } from "../../core/ops/unit.js";
import { transFindings } from "../../core/ops/trans.js";
import { probeHistory, probeStats } from "../../core/ops/probe.js";
import type { AskHuman, Question } from "../../core/model/item.js";
import type { Event } from "../../core/model/event.js";
import { DecisionMeta, type DecisionDoc } from "../../core/model/decision.js";
import { renumber as doRenumber } from "../../core/address/renumber.js";
import { parseAppRef } from "../../core/address/app-ref.js";
import { teCommand } from "../../core/address/te-command.js";
import {
  plannedPaths,
  setupWork,
  cleanupWork,
  mergeWork,
  snapshotDiff,
  rollbackWork,
  itemSnapshots,
  cleanupSnapshots,
  unmergedItemBranches,
  type MergeRepoSpec,
} from "../effects/effects.js";
import {
  checkRemoteClaims,
  fetchPlansRepo,
  fetchPlanRemotes,
  pullBeforeMutation,
  pushPlansAuto,
  remotePlanIds,
} from "../sync/sync.js";
import {
  loadMachineConfig,
  loadRegistry,
  registeredPrefixUses,
  resolveWorkspace,
  resourceRoots,
  resolveRepoDir,
  resolveRepoDirs,
  sameWorkspaceName,
  teHome,
} from "../../core/config/config.js";
import type { WorkspaceRuntime } from "../server/context.js";
import type { SessionRegistry } from "../sessions/sessions.js";
import type { Session } from "../../core/model/session.js";
import type { Index } from "../../core/index/index.js";
import { messagePriority, type MailVia, type Message } from "../store/mail.js";
import type { PerformResult } from "../store/store.js";
import { writeFileAtomic } from "../store/atomic.js";
import { ArtifactTrustStore } from "../store/artifact-trust.js";
import { WATCH_LIMIT_PATH } from "../watch/watch.js";
import { eventFileName, eventsSignature } from "../../core/events/log.js";
import { sweepPendingLessons } from "./sweep-lessons.js";
import { appNode, producerWorkspaceClosed } from "../links/app-access.js";
import {
  appLinkOverlays,
  composeAppLink,
  type ComposedAppLink,
  type ProducerRead,
} from "../links/app-overlay.js";
import {
  writeAppLink,
  type AppLinkWriteInput,
  type AppLinkWriteResult,
} from "../links/app-link-write.js";

/**
 * Workspace operations shared by MCP tools (compact text) and the human REST
 * API (JSON). All mutations go through the store's serialized queue.
 */

export interface Links {
  statusOf(ref: string): Status | undefined;
  index(name: string): Index | undefined;
  missing(): string[];
  /** TE-0868: probe and reload linked or registered sources — findings await it. */
  refresh?(): Promise<void>;
  /** TE-0868: one health pass shares one document-input scan per source. */
  withHealthPass?<T>(run: () => Promise<T>): Promise<T>;
  /** TE-0868: health findings for the consumer's declared App links. */
  appHealth?(index: Index, workspace: string): Finding[];
  /** TE-0868: foreign-index inputs those findings read — busts the findings cache. */
  appHealthSignature?(index: Index): string;
}

/** Title/summary words that mark an item as a fix — it always carries `bug`. */
/**
 * GL-0343/0344 + TE-0177: word limits for the short human-facing fields —
 * one table so the text-cut task tunes them in one place. Over-limit is a
 * warning line in the reply, never a refused action; a missing required
 * field still fails.
 */
const WORD_LIMITS = {
  question: 40,
  what: 40,
  how: 60,
  summary: 25,
  "ask_human.problem": 40,
  "ask_human.recommendation": 30,
  "ask_human option": 4,
  "advise.plain": 30,
  "advise.reason": 30,
} as const;
type WordField = keyof typeof WORD_LIMITS;

/** A limit is the target — the warning fires only past it plus the slack. */
const WORD_LIMIT_SLACK = 1.3;

function wordLimitWarn(field: WordField, text: string | undefined, required = false): string | undefined {
  const t = text?.trim() ?? "";
  if (!t) {
    if (required) throw new TeError("USAGE", `${field} is required`);
    return;
  }
  const n = t.split(/\s+/).filter(Boolean).length;
  const max = Math.floor(WORD_LIMITS[field] * WORD_LIMIT_SLACK);
  if (n > max) return `${field} is ${n} words — max ${WORD_LIMITS[field]} (+30% slack: ${max})`;
  return undefined;
}

/**
 * GL-0344: the human's decision card on reviews — problem ≤40 words,
 * recommendation ≤30 words, two or three options of ≤4 words. Over-limit
 * fields warn (TE-0177); a missing card or field, or a wrong options
 * count, still refuses.
 */
function askHumanWarnings(a: AskHuman | undefined, required: boolean): string[] {
  if (!a) {
    if (required) throw new TeError("USAGE", "ask_human is required — {problem, recommendation, options?}");
    return [];
  }
  const warnings: string[] = [];
  for (const w of [
    wordLimitWarn("ask_human.problem", a.problem, true),
    wordLimitWarn("ask_human.recommendation", a.recommendation, true),
  ]) if (w) warnings.push(w);
  if (a.options !== undefined) {
    if (a.options.length < 2 || a.options.length > 3) {
      throw new TeError("USAGE", `ask_human.options has ${a.options.length} entries — want 2 or 3`);
    }
    for (const o of a.options) {
      const w = wordLimitWarn("ask_human option", o, true);
      if (w) warnings.push(w);
    }
  }
  return warnings;
}

/**
 * TE-0362: an agent's stored recommendation for an item that waits for the
 * human — one record per (machine, item) at
 * `.teamengage/advice/<machine>/<ID>.json`. The machine sits in the path,
 * so two machines never write the same file (SC-01) and a plans merge
 * never conflicts. The record pins the item's status and version at write
 * time; a later change makes it stale and it stops being returned. The
 * daemon stores the text only — it calls no model.
 */
export interface AdviceRecord {
  item: string;
  /** the human action the agent recommends — admitted at write time */
  action: string;
  plain: string;
  reason: string;
  risk: "low" | "medium" | "high";
  /** the picked option — set when the action is answer */
  option?: string;
  /** the advising session and its declared model */
  by: string;
  model?: string;
  machine: string;
  /** write time — across machines the newest record wins */
  at: string;
  /** the item's status and version at write time — the staleness pin */
  status: string;
  version: number;
  /**
   * TE-0427: pending-lesson fields — never stored; adviceAll() fills them
   * from the open candidate when the record serves a `lesson:<n>` advice,
   * so the page shows the lesson text and links its source item.
   */
  n?: number;
  domain?: string;
  text?: string;
  source?: string;
}

/** The advice record's plans-relative path — the machine dir makes it single-writer. */
export function adviceRelPath(machine: string, id: string): string {
  return join("advice", machine, `${id}.json`);
}

/**
 * TE-0369: the advice-type tuple — action, item type, tier, project, risk —
 * that a trust suggestion, its card and the `trust_rule`/`trust_snooze`
 * events all key on. `tier` is the meta tier or "unset", `project` "" when
 * none — the same strings the advice_outcome record carries.
 */
export interface AdviceTypeRef {
  action: string;
  item_type: string;
  tier: string;
  project: string;
  risk: string;
}

/** TE-0369: one inbox suggestion — a rule the human may turn on for an advice type. */
export interface TrustSuggestion {
  advice: AdviceTypeRef;
  /** the current run of followed outcomes — the card's count */
  run: number;
  list: "auto_accept_rules" | "auto_approve_rules";
  /** the entry 'turn on' writes to workspace.yaml */
  rule: AutoAcceptRule;
  /** the advice type in plain words + the count */
  text: string;
  /** the rule rendered for the card */
  rule_text: string;
}

/**
 * TE-0430: one inbox promote suggestion — an accepted lesson repeated
 * lesson_promote_after times. `ref` is `#<domain>:<n>` (the live line
 * number). The human's OK writes `guidelines/<slug>.guideline.md` in
 * status proposed; a no dismisses the suggestion for good.
 */
export interface LessonPromotion {
  domain: string;
  /** the lesson's line number — the ref and the settle target */
  n: number;
  /** `#<domain>:<n>` — the card's ref and the guideline's first derived_from */
  ref: string;
  text: string;
  /** line (1) plus every repeat that merged into it */
  sightings: number;
  /** the items the repeats were learned on — derived_from after the ref */
  sources: string[];
  /** the newest sighting's timestamp */
  at: string;
}

/** TE-0607 / RL3: one lesson-file record's row — live or retired. */
export interface MemoryRecordView {
  /** the `#domain:n` ref */
  id: string;
  domain: string;
  n: number;
  kind: string;
  version: number;
  /** the live text — bare, selector suffix off */
  text: string;
  scope?: LessonScope;
  see?: string;
  at: string;
  /** the retire reason — present only on a retired record */
  retired?: string;
  /** TE-0587 / MM5: a preference/fact past memory_review_after — delivered marked (unconfirmed) */
  unconfirmed?: boolean;
  /** stored → live text when a supersede chain changed the record */
  diff?: { from: string; to: string };
}

/**
 * TE-0787: one bind-apps proposal — a live lesson-file record or a live
 * decision that carries no apps binding while its source item resolves
 * Apps. `ref` is `#domain:n` for a lesson-file record, the D-id for a
 * decision; `apps` are the App node ids the binding stores.
 */
export interface BindAppsProposal {
  ref: string;
  /** the record kind — lesson|rule|preference|fact, or decision */
  kind: string;
  apps: string[];
  /** the item the record was learned on (a lesson's basis, a decision's item) */
  item: string;
  /** the record's visible text — the human reviews before --apply */
  text: string;
}

/** TE-0607 / RL3: a pending candidate with its display fields resolved. */
export interface PendingLessonView extends PendingLesson {
  kind: string;
  scope?: LessonScope;
  see?: string;
  /** the record a supersedes proposal updates on approve — its next version */
  update?: { id: string; version: number; from: string; to: string };
}

/** TE-0607 / RL3: `te memory show` — a stored record or a pending proposal. */
export type MemoryShowView =
  | { record: MemoryRecordView; pending?: undefined }
  | { pending: PendingLesson | PendingLessonView; record?: undefined };

/** TE-0789: one knowledge entry on the App page — text, its ref, its marks. */
export interface AppKnowledgeEntry {
  /** the record's own id — `#domain:n`, a D-id, an item id, a guideline id */
  ref: string;
  /** the live text or title */
  title: string;
  /** ISO date the record was confirmed or created */
  at?: string;
  /** the item page the entry links to, when its source is a node */
  item?: string;
  /** the stored status of a node-sourced entry (guideline, idea, discussion) */
  status?: string;
  /** the lesson-file kind — lesson, rule, preference, fact */
  kind?: string;
  /** stale (lessons_stale_after) · conflict (conflicts_with) · unused (lesson_unused_after) · unconfirmed (memory_review_after) */
  marks?: string[];
  /** extra context — the decision ids a conflict mark names */
  note?: string;
}

/** TE-0789: the persona skill an App names — own case, with its node id. */
export interface AppKnowledgeSkill {
  name: string;
  /** TE-0817: the skill node's lifecycle state, when the node resolves */
  status?: string;
  item?: string;
}

/** TE-0789: GET /api/apps/<id>/knowledge — what an App teaches an agent. */
export interface AppKnowledgeView {
  app: {
    id: string;
    title?: string;
    repo?: string;
    aliases?: string[];
    file?: string;
  };
  /** the persona skill the App names (TE-0785), own case, with its node id */
  skill?: AppKnowledgeSkill;
  rules: AppKnowledgeEntry[];
  lessons: AppKnowledgeEntry[];
  guidelines: AppKnowledgeEntry[];
  decisions: AppKnowledgeEntry[];
  ideas: AppKnowledgeEntry[];
  discussions: AppKnowledgeEntry[];
  memory: AppKnowledgeEntry[];
}

/** TE-0801: GET /api/apps/<id>/policy — an App's delegation policy view. */
export interface AppPolicyView {
  app: {
    id: string;
    title?: string;
    repo?: string;
    aliases?: string[];
    file?: string;
  };
  /** the `app_policies` keys naming this App (id or alias) */
  own: AppPolicyGroups["own"];
  /** the `group:<name>` policies whose group lists this App */
  groups: AppPolicyGroups["groups"];
  /** the workspace default an unreached item gets */
  workspace_default: ReturnType<typeof workspaceDefaultPolicy>;
  /** the TE-0797 fold for this App alone — `te policy show <app>` data */
  effective: ReturnType<typeof foldPolicy>;
}

/** TE-0802: the workspace.yaml policy fields a human may set. The review
 *  field's name is read off the Policy schema — "review" is a pack
 *  literal the kernel guard bars from quoted kernel text. */
type PolicyFieldName = keyof Policy;
const POLICY_REVIEW_FIELD = Object.keys(Policy.shape).find(
  (k) => k !== "autonomy" && k !== "min_tier",
)! as PolicyFieldName;
const POLICY_FIELD_NAMES: readonly PolicyFieldName[] = [
  "autonomy",
  "min_tier",
  POLICY_REVIEW_FIELD,
];

/** TE-0802: one field change inside a policy write — old/new unset reads "unset". */
export interface PolicyChange {
  field: string;
  old?: string;
  new?: string;
}

/** TE-0802: POST /api/policy/set|clear — what the write landed. */
export interface PolicyChangeResult {
  /** the resolved target — App id, `group:<name>` or `#<domain>` */
  target: string;
  kind: "app" | "group" | "domain";
  /** the workspace.yaml keys written (an App may answer to several) */
  keys: string[];
  changes: PolicyChange[];
  /** the D-record ids written, one per changed field */
  decisions: string[];
}

/** TE-0802: a resolved policy target — the yaml map, its keys, its Apps. */
interface PolicyTargetRef {
  kind: "app" | "group" | "domain";
  label: string;
  map: "app_policies" | "domain_policies";
  entries: { key: string; policy?: Policy }[];
  createKey: string;
  apps: string[];
}

/** TE-0802: one yaml key's write inside a policy change. */
interface PolicyWrite {
  map: "app_policies" | "domain_policies";
  key: string;
  /** undefined = the clear verb removes the whole entry */
  policy?: Policy;
  changes: PolicyChange[];
}

/**
 * TE-0802: the D-record file for one policy field change — the same
 * shape decisionFile renders, born processed (the change is done —
 * nothing follows) with `item` the workspace sentinel since a policy
 * has no item.
 */
function policyDecisionFile(opts: {
  id: string;
  title: string;
  map: string;
  key: string;
  item: string;
  machine: string;
  now: string;
  apps: string[];
}): string {
  const meta = {
    id: opts.id,
    title: opts.title,
    decided_by: "human",
    machine: opts.machine,
    created: opts.now.slice(0, 10),
    item: opts.item,
    processed: opts.now,
    version: 1,
    ...(opts.apps.length ? { apps: opts.apps } : {}),
  };
  return (
    `${emitFrontmatter(meta)}\n` +
    `## Question\n${opts.map} '${opts.key}' — the human changed this policy\n\n` +
    `## Answer\n${opts.title}\n`
  );
}

/** TE-0369: one keep-or-off card — an override landed on a type that has a rule. */
export interface TrustRuleCheck {
  advice: AdviceTypeRef;
  list: "auto_accept_rules" | "auto_approve_rules";
  /** the live rule index in the list — the card shows #index+1 */
  index: number;
  rule: AutoAcceptRule;
  text: string;
  /** the override's event timestamp */
  at: string;
}

/** TE-0369: the per-type fold of trust events inside trustState(). */
interface TrustTypeState {
  /** the newest trust_rule event's record — state on/keep means the rule is live */
  rule?: { state: string; list?: string; index?: number; rule?: AutoAcceptRule; ts: string };
  /** the run count a snooze (or an off) hides the suggestion below double of */
  snoozedRun?: number;
  /** the newest overridden outcome's ts */
  lastOverride?: string;
}

/**
 * TE-0427: the actions a pending lesson admits — accept keeps it as its own
 * line, merge folds it into a named existing line, drop rejects it. Kept as
 * a const so the admitted-list error and the check share one source.
 */
const LESSON_ADVICE_ACTIONS = ["accept", "merge", "drop"] as const;

/**
 * A lesson advice pseudo-id `lesson:<n>` (any case, `:` or `-` separator)
 * → the pending candidate number, or undefined for a plain item id.
 */
export function parseLessonRef(id: string): number | undefined {
  const m = /^lesson[:-](\d+)$/i.exec(id.trim());
  return m ? Number(m[1]) : undefined;
}

/**
 * A merge target `#<domain>:<line>` or bare `<line>` — the domain defaults to
 * the pending candidate's own. Returns {domain, line} or undefined.
 */
export function parseLessonLineRef(
  option: string | undefined,
  defaultDomain: string,
): { domain: string; line: number } | undefined {
  const m = /^(?:#?([a-z0-9_-]+)\s*[:#]\s*)?(\d+)$/i.exec((option ?? "").trim());
  if (!m) return undefined;
  const domain = normalizeDomain(m[1] ?? defaultDomain);
  return domain ? { domain, line: Number(m[2]) } : undefined;
}

/** A stored record must at least carry item, action and its write time — anything else is skipped. */
function parseAdviceRecord(text: string): AdviceRecord | undefined {
  try {
    const r = JSON.parse(text) as AdviceRecord;
    return typeof r?.item === "string" && typeof r?.action === "string" && typeof r?.at === "string"
      ? r
      : undefined;
  } catch {
    return undefined;
  }
}

const FIX_WORDS =
  /\b(bug|bugfix|broke|broken|crash|defect|fix|fixed|fixes|fixing|hotfix|regression|repair)\b/i;

/** mtime-cached verify/<ID>.yaml per file — brief() runs per request (GL-0358). */
const verifyFileCache = new Map<string, { mtimeMs: number; file: VerifyFile }>();

/** mtime-cached checks+touches per file — findings() runs per request (GL-0348). */
interface ChecksAndTouches {
  mtimeMs: number;
  checks: Check[];
  error?: string;
  touches: Touch[];
}
const checkFileCache = new Map<string, ChecksAndTouches>();

/** One item's parsed `## Artifacts` — the shape artifactsOfItem returns. */
type ItemArtifact = Artifact & {
  item: string;
  local: boolean;
  machine?: string;
  attached_at?: string;
};
/**
 * Overlay `## Artifacts` per task file, keyed on the absolute file path and
 * checked against its mtime, size and the item's domains — the gallery and
 * the artifact file route read every task file otherwise (WorkspaceOps is
 * built per request, so the cache lives here like checkFileCache).
 */
const artifactsFileCache = new Map<
  string,
  { id: string; mtimeMs: number; size: number; domains: string; list: ItemArtifact[] }
>();

/**
 * A projected field that is one check (TE-0396 / K-f): an object-shaped
 * value carrying a `name` or a `run` — the `## Checks` shape. Field
 * names stay pack data; the daemon reads the shape, never a field
 * literal.
 */
function isCheckObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    (typeof (v as { name?: unknown }).name === "string" ||
      typeof (v as { run?: unknown }).run === "string")
  );
}

/** A check as brief carries it — an item's own and a projection-inherited one share the shape (TE-0396 / K-f). */
export interface BriefCheck extends Check {
  /** set on an inherited check — the projecting source node's id */
  inherited_from?: string;
  /** its title for display */
  inherited_title?: string;
  /** TE-0608 / RL4: a rule-carried check exports TE_BASE (the merge base) to its script */
  changed_only?: boolean;
  /** TE-0608 / RL4: the enforcing rule's `#domain:n` id */
  rule_id?: string;
  /** TE-0608 / RL4: the enforcing rule's text — printed before a failed check's output */
  rule_text?: string;
}

/** A check a waiver keeps off the item — brief and `te verify` show it as waived (TE-0396 / K-f). */
export interface WaivedCheck {
  /** the check's name — `<source id>: <check name>` so the row names the node it came from */
  name: string;
  /** the projecting source node */
  source: string;
  /** its title for display */
  title?: string;
  /** the reason the stored edge carries */
  reason?: string;
}

/**
 * The four `## Checks` rules (GL-0348 / TE-0342): a duplicate check name,
 * a check with no run, a check with no repo, and a check naming a repo
 * outside the item's Touches. One text for the validate findings and the
 * propose/edit refusals — returns one message per fault.
 */
function checkFaults(checks: Check[], touches: Touch[]): string[] {
  const repos = new Set(touches.map((t) => t.repo).filter(Boolean));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.name)) out.push(`duplicate check name '${check.name}'`);
    seen.add(check.name);
    if (!check.run?.trim()) out.push(`check '${check.name}' has no run`);
    if (!check.repo?.trim()) {
      out.push(`check '${check.name}' has no repo`);
    } else if (!repos.has(check.repo)) {
      out.push(
        `check '${check.name}' names repo '${check.repo}' outside Touches` +
          (repos.size ? ` (${[...repos].join(", ")})` : " (Touches has no repos)"),
      );
    }
  }
  return out;
}

/**
 * The loaded pack — the observed-value declarations (the verify result,
 * holder liveness) and their max_age (TE-0311 / K3). Same convention as
 * src/core/state/machine.ts: read once at module load.
 */
const PACK = loadPack();

/**
 * TE-0341: the key the propose duplicate check compares — case, spaces and
 * punctuation ignored, a leading "TASK-NN —" or "Bug:" prefix dropped.
 */
const titleKey = (title: string): string =>
  title
    .toLowerCase()
    .replace(/^\s*task-\d+[\s\-—–:]*/, "")
    .replace(/^\s*bug\s*:/, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "");

/** One App node as rankApps reads it — id plus the keys/labels a Touches prefix or a title can name. */
interface RankableApp {
  id: string;
  repo?: string;
  aliases?: string[];
  domains?: string[];
}

/**
 * TE-0766: the nearest Apps to an item — the rankDomains scoring run over
 * each App's id, repo, aliases and domains against the item's title,
 * summary and domains (the same ranking the approval refusal names).
 * Best first; every App comes back — a weak best is still the suggestion
 * a refusal or warning prints.
 */
function rankApps(
  apps: RankableApp[],
  input: { strong: string; lead: string; body: string },
  opts: { max?: number } = {},
): string[] {
  const defs: Record<string, DomainDef> = {};
  for (const a of apps) {
    defs[a.id] = {
      keywords: [a.repo, ...(a.aliases ?? []), ...(a.domains ?? [])].filter(
        (k): k is string => typeof k === "string" && k.length > 0,
      ),
    };
  }
  return rankDomains(input, defs, { min: 0, max: opts.max ?? 3 });
}

/** One `rule_checks:` entry's run spec (TE-0608 / RL4). */
type RuleCheckSpec = WorkspaceConfig["rule_checks"][string];

/**
 * TE-0608 / RL4: the checks the item's matched rules enforce. Each rule
 * row carries its `check:<name>` selector key; the workspace
 * `rule_checks` map gives the run spec. A rule's `repos` axis narrows
 * the item's Touches repos — the check runs once per selected repo (a
 * multi-repo item gets `<name>@<repo>` names), once repo-less when the
 * item touches no repo. `taken` seeds the file checks' names; a name
 * collision suffixes the rule id.
 */
function expandRuleChecks(
  rules: (ServedRule & { scope?: LessonScope })[],
  target: ScopeTarget,
  ruleChecks: WorkspaceConfig["rule_checks"],
  taken: Set<string>,
): BriefCheck[] {
  const out: BriefCheck[] = [];
  const itemRepos = target.repos ?? [];
  for (const r of rules) {
    const checkName = r.check;
    if (!checkName) continue;
    const spec: RuleCheckSpec | undefined = ruleChecks[checkName];
    if (!spec) continue;
    if (!scopeMatches(r.scope ?? {}, target)) continue;
    const scopeRepos = r.scope?.repos;
    const repos = itemRepos.filter(
      (repo) =>
        !scopeRepos?.length ||
        scopeMatches({ repos: scopeRepos }, { repos: [repo] }),
    );
    for (const repo of repos.length ? repos : [undefined]) {
      let name = repos.length > 1 ? `${checkName}@${repo}` : checkName;
      if (taken.has(name)) name = `${name} (${r.id})`;
      if (taken.has(name)) continue;
      taken.add(name);
      out.push({
        name,
        ...(repo !== undefined ? { repo } : {}),
        run: spec.run,
        ...(spec.timeout !== undefined ? { timeout: spec.timeout } : {}),
        ...(spec.changed_only === true ? { changed_only: true } : {}),
        rule_id: r.id,
        rule_text: r.text,
      });
    }
  }
  return out;
}

/**
 * A decision's ` (by <session>@<machine>, of <item>)` for brief — the
 * record's provenance the title line does not show (TE-0387 — a brief
 * decision line names its writer and its item like every other stream).
 */
const decisionProvenance = (d: DecisionDoc): string => {
  const parts = provenanceParts(recordOfDecision(d), false);
  return parts.length ? ` (${parts.join(", ")})` : "";
};

/**
 * TE-0783: the stored `apps:` strings on a decision record (TE-0768) —
 * App names or keys, never node ids; [] when the field is absent or not
 * a list of strings.
 */
const decisionAppNames = (d: { meta: DecisionMeta }): string[] => {
  const raw = (d.meta as unknown as Record<string, unknown>).apps;
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
};

/**
 * TE-0783: the reason a ranked context line prints — a 'same app' match
 * names the App node id it landed on.
 */
const contextReasonText = (r: { reason: string; app?: string; via?: string }): string =>
  r.reason === "used app" && r.app !== undefined
    ? `used app ${r.app} (used by ${r.via ?? "?"})`
    : r.app !== undefined
      ? `same app ${r.app}`
      : r.reason;

/**
 * The question a decision answered, one line (TE-0405): the frontmatter
 * `question` or the `## Question` section's text without its Options list.
 */
const decisionQuestion = (d: DecisionDoc): string => {
  const q = d.meta.question;
  if (typeof q === "string" && q.trim()) return q.replace(/\s+/g, " ").trim();
  const body = d.sections.find((s) => s.heading.toLowerCase() === "question")?.body ?? "";
  return body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^options?:/i.test(l) && !/^\d+\./.test(l))
    .join(" ");
};

/**
 * Display order for a decision's relation tag in brief (TE-0405): the
 * item's own first, its dependencies', then the parent chain's.
 */
const RELATION_ORDER = { "this item": 0, dependency: 1, "same plan": 2 } as const;

/**
 * TE-0404: the one-line harvest question — the submit/review tool
 * descriptions and their refusal texts all quote it.
 */
export const LESSON_QUESTION = "What cost you time, or what surprised you?";

/** The lesson answer a submit or a review may carry — 'none' records nothing. */
export interface LessonAnswer {
  text: string;
  domain?: string;
}

/**
 * TE-0822: classify a lesson text against the 'none' answer. Exact 'none'
 * (any case, trimmed) answers the harvest question with nothing;
 * 'none' followed by punctuation ('none — x', 'none: x') is a botched
 * none-answer, never a lesson; anything else — 'none of the tests …'
 * included — is a real lesson text.
 */
export function lessonNoneKind(text: string): "none" | "prefixed" | undefined {
  const t = text.trim();
  const m = /^none\b/i.exec(t);
  if (!m) return undefined;
  const rest = t.slice(m[0].length).trimStart();
  if (!rest) return "none";
  return /^[\p{L}\p{N}_]/u.test(rest) ? undefined : "prefixed";
}

/**
 * What proved a swept claim due (TE-0423): "pid gone" / "last_seen stale"
 * mark the early dead-holder release — a death, not a timeout;
 * "idle" / "dead" mark the auto_release_after paths as before.
 */
export type SweepCause = "idle" | "dead" | "pid gone" | "last_seen stale";

/**
 * TE-0454: the dispatch cap has one resolution path — workspace.yaml first,
 * the machine run concurrency as the fallback, and a valid persisted
 * max_issues over both. The dispatcher and the claim guard read this same
 * value, so a saved runtime cap cannot make one admit what the other refuses.
 */
export function defaultDispatchConcurrency(home?: string): number {
  if (!home) return 2;
  try {
    const run = loadMachineConfig(home).run;
    if (run !== undefined) return RunConfig.parse(run).concurrency;
  } catch {
    // machine config problems keep the historical fallback — same as dispatch
  }
  return 2;
}

/** The live dispatch cap: persisted runtime state when valid, else the configured value. */
export function effectiveDispatchMaxIssues(
  dispatch: WorkspaceConfig["dispatch"],
  home: string | undefined,
  workspace: string,
): number {
  const configured =
    dispatch?.max_issues ?? dispatch?.max_sessions ?? defaultDispatchConcurrency(home);
  if (!home) return configured;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(home, "dispatch", `${workspace}.json`), "utf8"),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return configured;
    const saved = (parsed as { max_issues?: unknown }).max_issues;
    if (typeof saved === "number" && Number.isInteger(saved) && saved >= 1) return saved;
  } catch {
    // absent or corrupt state keeps the configured cap — same as the dispatcher
  }
  return configured;
}


/** TE-0483: one stored waits_on entry — local item ids only, case-normalized. */
function normalizeWaitId(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ValidationError("waits_on entries must be item ids");
  }
  const v = raw.trim();
  if (v.includes(":")) {
    throw new ValidationError("waits_on takes item ids in this workspace, not ws:ID refs");
  }
  const id = v.toUpperCase();
  if (!isItemId(id)) throw new ValidationError(`bad waits_on item id '${raw}'`);
  return id;
}

/** Validate and dedupe the asker's structured wait list. */
function normalizeWaitsOn(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ValidationError("waits_on must be a list of item ids");
  const out = [...new Set(raw.map(normalizeWaitId))];
  return out.length ? out : undefined;
}

/** Read the passthrough field without trusting a hand-edited shape. */
function storedWaitsOn(meta: Record<string, unknown>): string[] {
  const raw = meta.waits_on;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && isItemId(x.toUpperCase())).map((x) => x.toUpperCase()))];
}

/**
 * The answer's wait decision (TE-0483): an explicit wait_option wins; without
 * one, the common answer form "wait for <ID>" keeps the wait. Any other
 * answer clears it, so a non-wait choice never leaves a silent gate behind.
 */
function answerKeepsWait(answer: string, waitsOn: string[], waitOption?: string): boolean {
  const a = answer.trim();
  if (waitOption) return a === waitOption;
  const low = a.toLowerCase();
  return /\bwait\b/.test(low) && waitsOn.some((id) => low.includes(id.toLowerCase()));
}

/**
 * TE-0484: item ids whose live dispatch child was started by `push --now`,
 * read from the same persisted dispatch state the cap resolves through.
 * Their claim is the one deliberate run over the cap; every other
 * dispatch-minted claim still stops at it. Absent or corrupt state
 * exempts nothing.
 */
export function dispatchNowRunItems(home: string | undefined, workspace: string): Set<string> {
  const ids = new Set<string>();
  if (!home) return ids;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(home, "dispatch", `${workspace}.json`), "utf8"),
    );
    const saved = (parsed as { now_runs?: unknown }).now_runs;
    if (Array.isArray(saved)) {
      for (const id of saved) if (typeof id === "string") ids.add(id);
    }
  } catch {
    // absent or corrupt state exempts nothing — same as the cap fallback
  }
  return ids;
}

/**
 * LC4 (TE-0569): the per-workspace findings state. opsFor() builds a fresh
 * WorkspaceOps per request, so the state keys on the runtime, not the
 * instance. Per-item findings are cached by section and recomputed only
 * for the ids a write delta names plus their referrers; the workspace-wide
 * sections recompute on every pass (they are cheap) and the expensive
 * file/git readers keep their own signatures.
 */
interface FindingsState {
  /** ChangeLog version the per-item caches reflect (-1 = never assembled) */
  version: number;
  /** TE-0550 whole-key — the fallback for indexes without a ChangeLog */
  legacyKey?: string;
  /** the last assembled array — served while every input signature holds */
  result?: Finding[];
  fileSig?: string;
  bucket?: number;
  folderSig?: string;
  packSig?: string;
  extraSig?: string;
  /** the Index the per-item caches were computed against — a reindex
   *  swaps the object, and its non-item inputs (decisions, source files)
   *  leave no ChangeLog delta, so a swap is an epoch like a folder edit */
  index?: Index;
  seeded: boolean;
  /** per-item findings by section — section name → item id → findings */
  sections: Map<string, Map<string, Finding[]>>;
  /** ref adjacency for neighbour expansion: named id → ids that name it */
  referrers: Map<string, Set<string>>;
  /** item id → the local ref ids it names (depends_on/parent/relates) */
  outRefs: Map<string, string[]>;
  adjacencyBuilt: boolean;
  opsDocs?: { key: string; findings: Finding[] };
  probe?: { key: string; findings: Finding[] };
  lessons?: {
    key: string;
    rows: { ref: string; at: number; text: string; path: string; kind: string }[];
  };
  doneBranch?: { key: string; findings: Finding[] };
  plansRepoRoot?: string | null;
  plansRepoRootSig?: string;
}

const findingsStates = new WeakMap<WorkspaceRuntime, FindingsState>();

/** The per-item finding sections, in the order validate() emits them. */
const ITEM_SECTIONS = [
  "link",
  "refs",
  "target",
  "type",
  "date",
  "simple",
  "check",
  "spawn",
] as const;

/** The local item ids one item's depends_on/parent/relates name — the refs
 *  the per-item findings read (cross-workspace and malformed refs skipped). */
function itemRefIds(it: IndexedItem): string[] {
  const out: string[] = [];
  const refs = [...it.meta.depends_on, ...(it.meta.parent ? [it.meta.parent] : []), ...it.meta.relates];
  for (const ref of refs) {
    try {
      const p = parseItemRef(ref);
      if (!p.workspace) out.push(p.id);
    } catch {
      /* bad ref → the item's own dangling_ref finding */
    }
  }
  return out;
}

/**
 * TE-0658: the values an enum-kind editable field accepts — the literal
 * `values` list, or the pack's own types/statuses for a `values_ref`.
 */
function editableEnumValues(pack: Pack, spec: FieldSpec | undefined): string[] {
  if (spec?.kind !== "enum") return [];
  if (spec.values_ref === "types") return pack.types.map((t) => t.id);
  if (spec.values_ref === "statuses") return pack.statusIds;
  return spec.values ?? [];
}

/** `mtime:size` of one file, "-" when absent — the fileSig shape pack/load uses. */
function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
}

/**
 * The stamp webBundleStale() reads (validate.ts): the bundle mtime plus the
 * newest top-level web/*.js|css source — a source edit or a rebuild busts
 * the findings cache exactly when the stale-bundle finding could flip.
 */
function webBundleStamp(): string {
  try {
    const webDir = defaultWebDir();
    const distApp = join(webDir, "dist", "app.js");
    const distM = existsSync(distApp) ? statSync(distApp).mtimeMs : 0;
    let newest = 0;
    for (const name of readdirSync(webDir)) {
      if (!name.endsWith(".js") && !name.endsWith(".css")) continue;
      const p = join(webDir, name);
      if (!statSync(p).isFile()) continue;
      newest = Math.max(newest, statSync(p).mtimeMs);
    }
    return `${distM}:${newest}`;
  } catch {
    return "";
  }
}

/**
 * A workspace's memory_review_after as ms (TE-0587 / MM5) — the config
 * key rides the schema as string|number: 0 (or a 0-length duration)
 * disables the (unconfirmed) mark and the memory_review finding; an
 * absent or unparsable value defaults to 60d. Any workspace config can
 * answer — a memory_from link's own setting governs its memories.
 */
function memoryReviewAfterMsOf(raw: unknown): number {
  if (raw === 0 || raw === "0") return 0;
  try {
    const ms = parseDuration(String(raw ?? "60d"));
    return ms > 0 ? ms : 0;
  } catch {
    return 60 * 86_400_000;
  }
}

/** One steward_decision event as the desk and the inbox read it (TE-0778). */
export interface StewardDecisionRow {
  at: string;
  item?: string;
  mandate?: string;
  event?: string;
  decision?: string;
  recommendation?: string;
  model?: string;
  run?: string;
}

/** The inbox/desk row for one steward_decision event — shared by the log and the escalation list. */
function stewardDecisionRow(e: Event): StewardDecisionRow {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return {
    at: e.ts,
    ...(e.item ? { item: e.item } : {}),
    ...(str(d.mandate) ? { mandate: str(d.mandate) } : {}),
    ...(str(d.event) ? { event: str(d.event) } : {}),
    ...(str(d.decision) ? { decision: str(d.decision) } : {}),
    ...(str(d.recommendation) ? { recommendation: str(d.recommendation) } : {}),
    ...(str(d.model) ? { model: str(d.model) } : {}),
    ...(e.session ? { run: e.session } : {}),
  };
}

/**
 * TE-0798: policy refusals already written to the event log, keyed by
 * plans dir + item + move + policy source + caller state. The daemon
 * sweeps re-evaluate the same blocked item every tick; the cache keeps one
 * event per distinct refusal without touching the item file (a Log
 * annotation would bump the version and stale live advice).
 */
const POLICY_REFUSALS_LOGGED = new Set<string>();

/** What one fixed-steward amend did — or would do on a dry run. */
export interface MandateAmendOutcome {
  mandate: Mandate;
  moves: ExclusiveMove[];
  refusals: ExclusiveRefusal[];
  /** every mandate record written by a real amend; empty on dry_run */
  changed: Mandate[];
  dry_run: boolean;
}

export class WorkspaceOps {
  /** the process clock — sweeps, gates and record stamps read it (TE-0310); defaults to the store's */
  private clock: Clock;

  constructor(
    readonly wsr: WorkspaceRuntime,
    private sessions: SessionRegistry,
    private links?: Links,
    /** home dir for machine-local clones/snapshots (~/.teamengage). */
    private home?: string,
    clock?: Clock,
  ) {
    this.clock = clock ?? wsr.store.clock;
  }

  /**
   * TE-0704: the daemon's loaded workspaces — the mirror command resolves a
   * source item in one and the mirror_source_done finding reads source
   * statuses through it. Set by the route layer (opsFor); absent in tests.
   */
  workspaces?: Map<string, WorkspaceRuntime>;

  get store() {
    return this.wsr.store;
  }
  get index() {
    return this.wsr.store.idx;
  }

  // ---- folders (TE-0527) -------------------------------------------------

  /** The folder set a node's type belongs to, when the loaded packs declare one. */
  private folderSetOf(it: IndexedItem): string | undefined {
    const packs = this.index.loadedPacks();
    const nodePack = this.index.packOf(it)?.name ?? it.pack ?? this.index.pack ?? packs[0]?.name ?? "teamengage";
    return acceptingFolderSet(packs, nodePack, it.meta.type)?.key;
  }

  /**
   * The node's effective filing in its type's set. A node written before
   * folder sets has no move record and reads as a set-root item; a latest
   * move in another set (including `none`) is not membership.
   */
  private folderMembership(it: IndexedItem): { set: string; folder?: string } | undefined {
    const set = this.folderSetOf(it);
    if (!set) return undefined;
    const filing = this.store.itemFiling(it);
    if (filing === undefined) return { set };
    if (filing.set !== set) return undefined;
    return { set, ...(filing.folder !== undefined ? { folder: filing.folder } : {}) };
  }

  /** Resolve and validate the query/search folder selectors once per call. */
  private folderSelector(filter: FolderFilter): FolderSelector {
    const folder = filter.folder?.trim().toLowerCase() || undefined;
    if (filter.sub === true && folder === undefined) {
      throw new ValidationError("sub=true needs folder=<folder-id>");
    }
    let folderSet: string | undefined;
    const subtree = new Set<string>();
    if (folder !== undefined) {
      const node = this.store.folderNode(folder);
      if (!node) throw new NotFoundError(`folder ${folder} not found`);
      folderSet = folderSetKey(node.pack, node.set);
      subtree.add(folder);
      if (filter.sub === true) {
        let grew = true;
        while (grew) {
          grew = false;
          for (const f of this.store.folderNodes()) {
            if (f.parent !== undefined && subtree.has(f.parent) && !subtree.has(f.id)) {
              subtree.add(f.id);
              grew = true;
            }
          }
        }
      }
    }
    let set: string | undefined;
    if (filter.set !== undefined) {
      const ref = filter.set.trim().toLowerCase();
      const resolved = resolveFolderSet(this.index.loadedPacks(), ref);
      if (!resolved) throw new ValidationError(`folder set '${ref}' is unknown or ambiguous`);
      set = resolved.key;
    }
    if (folderSet !== undefined && set !== undefined && folderSet !== set) {
      throw new ValidationError(`folder ${folder} is in set '${folderSet}', not '${set}'`);
    }
    return {
      active: folder !== undefined || set !== undefined || filter.unfiled !== undefined,
      ...(folder !== undefined ? { folder } : {}),
      subtree,
      set: set ?? folderSet,
      ...(filter.unfiled !== undefined ? { unfiled: filter.unfiled } : {}),
    };
  }

  private folderMatches(it: IndexedItem, selector: FolderSelector): boolean {
    if (!selector.active) return true;
    const membership = this.folderMembership(it);
    if (!membership) return false;
    if (selector.set !== undefined && membership.set !== selector.set) return false;
    if (selector.folder !== undefined) {
      if (membership.folder === undefined) return false;
      const inside = selector.subtree.size > 1
        ? selector.subtree.has(membership.folder)
        : membership.folder === selector.folder;
      if (!inside) return false;
    }
    if (selector.unfiled !== undefined && (membership.folder === undefined) !== selector.unfiled) return false;
    return true;
  }

  /** The folder sets and their current contents — flat folders; callers render the tree. */
  listFolders(setRef?: string) {
    const packs = this.index.loadedPacks();
    const specs = packs.flatMap((pack) =>
      (pack.folder_sets ?? []).map((set) => ({ pack, set, key: folderSetKey(pack.name, set.id) })),
    );
    let chosen = specs;
    if (setRef !== undefined) {
      const ref = setRef.trim().toLowerCase();
      const resolved = resolveFolderSet(packs, ref);
      if (!resolved) throw new ValidationError(`folder set '${ref}' is unknown or ambiguous`);
      chosen = specs.filter((s) => s.key === resolved.key);
    }
    const itemRow = (it: IndexedItem) => ({
      id: it.meta.id,
      title: it.meta.title,
      type: it.meta.type,
      status: it.meta.status,
    });
    const byOrderName = (a: FolderNode, b: FolderNode) => {
      const ao = typeof a.fields?.order === "number" ? a.fields.order : Number.POSITIVE_INFINITY;
      const bo = typeof b.fields?.order === "number" ? b.fields.order : Number.POSITIVE_INFINITY;
      return ao - bo || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);
    };
    return {
      sets: chosen.map(({ pack, set, key }) => {
        const members = [...this.index.items.values()].filter(
          (it) => !it.meta.archived && this.folderMembership(it)?.set === key,
        );
        const folders = this.store.folderNodes()
          .filter((node) => folderSetKey(node.pack, node.set) === key)
          .sort(byOrderName)
          .map((node) => ({
            ...node,
            items: members
              .filter((it) => this.folderMembership(it)?.folder === node.id)
              .sort((a, b) => compareIds(a.meta.id, b.meta.id))
              .map(itemRow),
          }));
        const root_items = members
          .filter((it) => this.folderMembership(it)?.folder === undefined)
          .sort((a, b) => compareIds(a.meta.id, b.meta.id))
          .map(itemRow);
        return {
          key,
          pack: pack.name,
          set: set.id,
          accepts: set.accepts,
          fields: set.fields ?? {},
          show: set.show ?? [],
          folders,
          root_items,
        };
      }),
    };
  }

  async createFolder(
    input: { set: string; name: string; parent?: string; fields?: Record<string, unknown> },
    actor: Session | "human" | "daemon",
  ): Promise<FolderNode> {
    return await this.store.createFolder(input.set.trim().toLowerCase(), input.name, this.actorFor(actor), {
      ...(input.parent !== undefined ? { parent: input.parent.trim().toLowerCase() } : {}),
      ...(input.fields !== undefined ? { fields: input.fields } : {}),
    });
  }

  async renameFolder(id: string, name: string, actor: Session | "human" | "daemon"): Promise<FolderNode> {
    return await this.store.renameFolder(id.trim().toLowerCase(), name, this.actorFor(actor));
  }

  /** Move several item or folder ids to one folder, or to their set root with `to: "root"`. */
  async folderMove(ids: string[], to: string, actor: Session | "human" | "daemon") {
    const targetText = to.trim().toLowerCase();
    if (!targetText) throw new ValidationError("mv needs a target folder id or 'root'");
    const target = targetText === "root" ? undefined : targetText;
    if (target !== undefined && this.store.folderNode(target) === undefined) {
      throw new NotFoundError(`folder ${target} not found`);
    }
    const planned = ids.map((raw) => {
      const clean = raw.trim();
      if (!clean) throw new ValidationError("mv ids must be non-empty");
      if (clean.toLowerCase().startsWith("f-")) {
        const id = clean.toLowerCase();
        if (this.store.folderNode(id) === undefined) throw new NotFoundError(`folder ${id} not found`);
        return { kind: "folder" as const, id };
      }
      const id = clean.toUpperCase();
      if (!this.index.get(id)) throw new NotFoundError(`item ${id} not found`);
      return { kind: "item" as const, id };
    });
    if (!planned.length) throw new ValidationError("mv needs at least one item or folder id");
    const who = this.actorFor(actor);
    for (const entry of planned) {
      if (entry.kind === "folder") await this.store.moveFolder(entry.id, target, who);
      else await this.store.fileItem(entry.id, target, who);
    }
    return { moved: planned.map((entry) => ({ ...entry, to: target ?? "root" })) };
  }

  async deleteFolder(id: string, actor: Session | "human" | "daemon"): Promise<{ id: string }> {
    const clean = id.trim().toLowerCase();
    await this.store.deleteFolder(clean, this.actorFor(actor));
    return { id: clean };
  }

  // ---- sessions ---------------------------------------------------------

  async hello(
    agent: string,
    pid?: number,
    tier?: Session["tier"],
    role?: Session["role"],
    model?: string,
    label?: string,
    dispatch?: boolean,
    carryFrom?: string,
    adopt = true,
  ): Promise<{ session: Session; resume: Claim[]; resumable: Claim[] }> {
    // GL-0360: the model id is stored lowercased — convert, never refuse
    const session = this.sessions.hello(agent, {
      pid,
      tier,
      role,
      model: model?.toLowerCase(),
      label,
      // TE-0503: the workspace this hello resolved — /api/sessions scopes
      // the team page's session list by it
      workspace: this.wsr.ws.name,
    });
    // only claims held by NOT-LIVE sessions are candidates — a second window
    // of the same agent on this machine must not take over a live session's
    // claims. (Not live = the session's observation went away or dead:
    // transport closed, client process gone, or minted before a daemon
    // restart.) The one takeover rule decides (TE-0385 / K4).
    const taker = { kind: "agent" as const, machine: session.machine };
    const dead = this.sessions
      .resumeClaims(agent, this.index.claims.values())
      .filter((c) => mayTakeClaim(taker, c, this.sessions.actorState(c.holder)));
    // TE-0211 label-only adoption: many sessions share one agent name (every
    // dispatch, every te run child, every interactive chat), so a hello may
    // adopt only the claim of its own label item — plus, on a repeat hello
    // over the same connection, the claims of the session it replaces.
    // Adopting every dead claim of the name stranded claims on sessions that
    // never worked them and filled the dispatch cap after each restart.
    // The other dead claims are listed as resumable: claim one to take it over.
    const prior = adopt
      ? dead.filter(
          (c) => (label !== undefined && c.item === label) || (carryFrom !== undefined && c.holder === carryFrom),
        )
      : [];
    const resumable = dead.filter((c) => !prior.includes(c));
    const resume = await this.store.rebindClaims(prior, session.id, session.model);
    if (dispatch) this.sessions.markDispatchMinted(session.id);
    return { session, resume, resumable };
  }

  private actorFor(session: Session | "human" | "daemon"): Actor {
    if (session === "daemon") return this.daemonActor();
    if (session === "human") {
      return { kind: "human", session: "human", machine: this.wsr.store.machine };
    }
    this.sessions.touch(session.id);
    // TE-0385 / K4: the session IS one Actor record
    return actorOfSession(session);
  }

  /**
   * TE-0368: one `advice_outcome` event right after a human action on an
   * item that held a current advice — followed when the applied action is
   * the advised one, overridden on any other. The outcome rides its own
   * event (the kernel's event builder knows nothing of advice) carrying
   * the whole advice type — action, item type, tier, project, risk — so
   * the trust rows are a pure replay of the log, no stored counter. A
   * stale record counts as neither: the caller snapshots before the
   * transition and adviceFor() pins status+version.
   */
  private async recordAdviceOutcome(
    it: IndexedItem,
    rec: AdviceRecord,
    applied: string,
  ): Promise<void> {
    const outcome = applied === rec.action ? "followed" : "overridden";
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      item: it.meta.id,
      action: "advice_outcome",
      note: `${outcome} — advised ${rec.action}, did ${applied}`,
      data: {
        advice: {
          action: rec.action,
          applied,
          outcome,
          risk: rec.risk,
          item_type: it.meta.type,
          tier: it.meta.tier ?? "unset",
          project: it.meta.project ?? "",
        },
      },
    });
  }

  /**
   * `store.perform` for the human actor (TE-0368) — snapshots the item's
   * current advice before the write and records the outcome after. The
   * lookup runs first because any action bumps the version and makes the
   * record stale: one advice yields at most one outcome.
   */
  private async humanPerform(
    id: string,
    action: Action,
    ctx: Parameters<WorkspaceRuntime["store"]["perform"]>[4] = {},
    as?: string,
  ): Promise<PerformResult> {
    const it = this.item(id);
    const rec = await this.adviceFor(it.meta.id);
    // `as` keeps the human seat (the by: human gate and mandate powers are
    // unchanged) but names who actually acted — a steward run answering
    // under its mandate — so records show the real decider
    const actor: Actor =
      as === undefined
        ? this.actorFor("human")
        : { kind: "human", session: as, machine: this.wsr.store.machine };
    const r = await this.store.perform(id, it.meta.version, actor, action, ctx);
    if (rec) await this.recordAdviceOutcome(it, rec, action.type);
    // TE-0818: a workspace skill's lifecycle moves its agent-dir links —
    // the transition already committed, so link outcomes ride the reply
    // as notes and never refuse it
    const linkNotes = this.workspaceSkillLinkNotes(it, r.meta.status);
    if (linkNotes.length > 0) r.notes = linkNotes;
    return r;
  }

  /**
   * TE-0818: the agent skill-folder links a workspace-skill node's status
   * drives — a terminal status links the skill's folder into each agent
   * home dir that exists, any other status removes only the link that
   * points at that folder (a real dir or a foreign link keeps its place
   * and is named). Runs only here, after a human action: daemon start
   * and sync never touch links — a skill with no status yet reads as the
   * type's initial state and stays unlinked until the human activates it.
   */
  private workspaceSkillLinkNotes(it: IndexedItem, status: string | undefined): string[] {
    if (it.meta.status === status) return [];
    const pack = this.index.packOf(it) ?? PACK;
    const target = skillLinkTarget(pack, it.meta.type, join(this.wsr.ws.plansDir, it.path));
    if (target === undefined) return [];
    return syncWorkspaceSkillLinks({
      home: this.home ?? homedir(),
      name: target.name,
      sourceDir: target.sourceDir,
      active: pack.terminal.has(status ?? ""),
    });
  }

  dependencySatisfied(ref: string): boolean {
    let parsed: ReturnType<typeof parseItemRef>;
    try {
      parsed = parseItemRef(ref);
    } catch {
      return false;
    }
    const local = parsed.workspace ? undefined : this.index.getInsensitive(parsed.id);
    const status = local?.meta.status ?? this.links?.statusOf(ref);
    return (
      status !== undefined &&
      depSatisfied(status, this.wsr.ws.config.review_unblocks, local?.meta.unblocks_on)
    );
  }

  depsDone(it: IndexedItem): boolean {
    return (it.meta.depends_on ?? []).every((ref) => this.dependencySatisfied(ref));
  }

  /**
   * TE-0194: acceptance is stricter than starting work — a dependency must
   * reach a satisfied_by status, not just in_review under review_unblocks,
   * before the item lands. Returns the depends_on refs still open; an
   * unparseable or unknown dep counts as open.
   */
  acceptBlockedDeps(it: IndexedItem): string[] {
    return it.meta.depends_on.filter((ref) => {
      let parsed;
      try {
        parsed = parseItemRef(ref);
      } catch {
        return true;
      }
      const local = parsed.workspace ? undefined : this.index.get(parsed.id);
      const status = local?.meta.status ?? this.links?.statusOf(ref);
      return status === undefined || !DEPENDENCY_ACCEPTANCE_STATUSES.has(status);
    });
  }

  // ---- reads ------------------------------------------------------------

  /**
   * `session`: the asking session — its tier hides items above it (its own
   * tier first) and its role picks the pool: a reviewer gets in_review items
   * it did not submit, a planner gets ready sources nothing references yet and
   * light-authored drafts to vet, a coder (or no role) gets ready items as
   * usual (GL-0323).
   */
  next(limit = 3, domain?: string, session?: Session, scope?: string): IndexedItem[] {
    const d = domain ? normalizeDomain(domain) : undefined;
    // TE-0793: the session focus narrows the pool to its Apps — scope=all
    // widens this one call
    const focusApps = this.focusAppIdSet(session, scope);
    if (session?.role === "reviewer") {
      // DE-0161: the reviewer must be a different model family — hide
      // submissions the same family produced (model id, or agent name as
      // the fallback)
      const mine = session.model ?? session.agent;
      const reviewerActor = {
        kind: "agent" as const,
        session: session.id,
        machine: session.machine,
        ...(session.model ? { model: session.model } : {}),
      };
      const selectedFor = (i: IndexedItem) =>
        selectionMatchesReviewerSession(i.meta.reviewer_selection, reviewerActor);
      return [...this.index.items.values()]
        .filter((i) => i.meta.status === REVIEW_STATUS && !i.meta.archived)
        .filter((i) => i.claim?.holder !== session.id) // never your own submission
        // TE-0873: a personal selection takes the item out of every reviewer queue;
        // an agent selection names the one reviewer session that may see it
        .filter((i) => i.meta.reviewer_selection?.kind !== "human")
        .filter((i) => !i.meta.reviewer_selection || selectedFor(i))
        .filter((i) => {
          if (selectedFor(i)) return true;
          const submitter = i.meta.submitted_model ?? i.claim?.holder.split("@")[0];
          return !submitter || modelFamily(submitter) !== modelFamily(mine);
        })
        // GL-0361: review_models — only items this model may review; the
        // human's exact selection is the item-scoped exception (TE-0873)
        .filter((i) => {
          if (selectedFor(i)) return true;
          const rm = this.wsr.ws.config.review_models;
          if (!rm) return true;
          if (!session.model) return false;
          if (tierRank(i.meta.tier) >= tierRank(rm.deep_from_tier)) {
            return !!rm.deep && session.model === rm.deep;
          }
          const allowed = [rm.quick, rm.deep].filter(Boolean);
          return allowed.length === 0 || allowed.includes(session.model);
        })
        .filter((i) => !d || i.meta.domains.includes(d))
        .filter((i) => this.focusMatch(i, focusApps))
        .slice(0, limit);
    }
    if (session?.role === "planner") {
      return [...this.index.items.values()]
        .filter((i) => !i.meta.archived)
        .filter(
          (i) =>
            // sources: only ready ones with no live referrer — a draft is
            // not offered (the human's approve queues it) and a referenced
            // one is planned already; refs left only by dropped items count as free
            (isSourceType(i.meta.type) &&
              i.meta.status === READY_STATUS &&
              (i.idea_refs ?? []).every(
                (rid) => this.index.get(rid)?.meta.status === DROPPED_STATUS,
              )) ||
            (i.meta.status === DRAFT_STATUS && i.meta.authored_tier === "light" && !i.meta.vetted_by),
        )
        .filter((i) => !d || i.meta.domains.includes(d))
        .filter((i) => this.focusMatch(i, focusApps))
        .slice(0, limit);
    }
    const tier = session?.tier;
    const claimedTargets = [...this.index.claims.values()]
      .filter((c) => !c.conflicted)
      .flatMap((c) => c.targets);
    // TE-0344 touch_overlap: hold — a ready item whose Touches overlap an
    // in-flight claim's is held, not offered
    const held = this.touchHeldIds();
    return this.index
      .readyItems()
      .filter((i) => !isContainerType(i.meta.type) && !isSourceType(i.meta.type)) // plans and sources — agents claim tasks
      .filter((i) => !d || i.meta.domains.includes(d))
      .filter(
        (i) => !targetsOverlap(i.meta.targets, claimedTargets, resourceRoots(this.wsr.ws)).overlap,
      )
      .filter((i) => !held.has(i.meta.id))
      .filter((i) => !tier || !i.meta.tier || tierRank(i.meta.tier) <= tierRank(tier))
      .filter((i) => this.focusMatch(i, focusApps))
      .map((i, n) => ({ i, n, k: tier && i.meta.tier === tier ? 0 : 1 }))
      .sort((a, b) => a.k - b.k || a.n - b.n)
      .map((x) => x.i)
      .slice(0, limit);
  }

  // ---- domains ------------------------------------------------------------

  /** The vocabulary with item counts (archived items not counted as open). */
  async domains() {
    const defs = await this.store.currentDomains();
    const names = new Set(Object.keys(defs));
    for (const it of this.index.items.values()) for (const d of it.meta.domains) names.add(d);
    // TE-0802: the domain_policies entry reaching each name — the Domains
    // page's policy editor reads it (matched normalized, like the fold)
    const domainPolicies = this.wsr.ws.config.domain_policies ?? {};
    const policyOf = (name: string) => {
      const want = normalizeDomain(name);
      const key = Object.keys(domainPolicies).find((k) => normalizeDomain(k) === want);
      return key === undefined ? undefined : { key, policy: domainPolicies[key] };
    };
    return [...names].sort().map((name) => {
      const items = [...this.index.items.values()].filter((i) => i.meta.domains.includes(name));
      const policy = policyOf(name);
      return {
        name,
        description: defs[name]?.description,
        keywords: defs[name]?.keywords ?? [],
        cross_cutting: defs[name]?.cross_cutting === true,
        color: domainColor(name, defs[name]),
        count: items.filter((i) => !i.meta.archived).length,
        open: items.filter((i) => !i.meta.archived && !isTerminal(i.meta.status))
          .length,
        archived: items.filter((i) => i.meta.archived).length,
        ...(policy ? { policy } : {}),
      };
    });
  }

  async setDomains(id: string, domains: string[], actor: Session | "human") {
    this.item(id);
    return this.store.setDomains(id, domains, this.actorFor(actor));
  }

  defineDomain(name: string, patch: DomainDef) {
    return this.store.defineDomain(name, patch);
  }

  renameDomain(from: string, to: string) {
    return this.store.renameDomain(from, to, this.actorFor("human"));
  }

  deleteDomain(name: string) {
    return this.store.deleteDomain(name, this.actorFor("human"));
  }

  // ---- shared lessons per domain (GL-0322) ----------------------------------

  /**
   * TE-0404: "hard" work — the item needed a retry: an issues verdict, a
   * bounce or a handoff in its history, or a submission before this one
   * (the same signals deriveLessonNudges counts; a dead-claim takeover
   * alone does not qualify). The submit and review tools ask the lesson
   * question on these (`LESSON_QUESTION`).
   */
  async hardItem(id: string): Promise<boolean> {
    const it = this.index.get(id);
    if (!it) return false;
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    return r.events.some(
      (e) =>
        e.item === it.meta.id &&
        (e.action === "submit" ||
          e.action === "handoff" ||
          e.action === "bounce" ||
          (e.action === REVIEW_ACTION && (e.note ?? "").startsWith("issues"))),
    );
  }

  /**
   * TE-0404: resolve the lesson answer's domain before the action runs —
   * 'none' (or an empty answer) gives undefined and records nothing; the
   * default is the item's first domain; an unknown or unresolvable domain
   * refuses early, so a bad answer never surfaces after the work landed.
   */
  async lessonAnswerDomain(
    id: string,
    lesson: LessonAnswer | undefined,
  ): Promise<string | undefined> {
    const text = lesson?.text?.trim();
    if (!text) return undefined;
    // TE-0822: exact 'none' records nothing; 'none' before punctuation is a
    // botched none-answer — refused here, before the submit/review runs
    const noneKind = lessonNoneKind(text);
    if (noneKind === "none") return undefined;
    if (noneKind === "prefixed") {
      throw new ValidationError(
        `lesson: '${text}' is a 'none' answer with extra words — write exact 'none' when there is no lesson, or remove the 'none' prefix and write the real lesson`,
      );
    }
    const d = normalizeDomain(lesson?.domain ?? this.item(id).meta.domains[0] ?? "");
    if (!d) {
      throw new ValidationError(`lesson needs a domain — ${id} has none to default to`);
    }
    if (!(await this.knownDomains()).has(d)) {
      throw new InvalidTransitionError(
        `lesson: unknown domain '${d}' — define it first (domains page or a domains: tag on an item)`,
      );
    }
    return d;
  }

  /** Domains a lesson may name: the vocabulary plus every name items use. */
  private async knownDomains(): Promise<Set<string>> {
    const defs = await this.store.currentDomains();
    const names = new Set(Object.keys(defs));
    for (const it of this.index.items.values()) for (const d of it.meta.domains) names.add(d);
    return names;
  }

  /**
   * TE-0774: the best near-duplicate of `body` across `domains` — a live
   * lesson record or an open pending proposal whose word-set similarity
   * (lesson_merge_similarity, default 0.6) reaches the threshold. A live
   * record wins over a pending one: an accepted lesson's repeat is a
   * sighting on the TE-0430 counter, a pending one's a folded proposal.
   */
  private async lessonMergeMatch(
    plansDir: string,
    domains: string[],
    body: string,
  ): Promise<
    | { live: { domain: string; n: number; rec: KernelRecord }; pending?: undefined }
    | { pending: PendingLesson; live?: undefined }
    | undefined
  > {
    const threshold = this.wsr.ws.config.lesson_merge_similarity;
    let live:
      | { domain: string; n: number; rec: KernelRecord; score: number }
      | undefined;
    for (const dom of domains) {
      for (const { n, rec } of await liveLessonEntries(plansDir, dom)) {
        const score = lessonSimilarity(body, lessonTextOf(liveBody(rec)));
        if (score >= threshold && (live === undefined || score > live.score)) {
          live = { domain: dom, n, rec, score };
        }
      }
    }
    if (live) return { live: { domain: live.domain, n: live.n, rec: live.rec } };
    let pending: { p: PendingLesson; score: number } | undefined;
    for (const p of await pendingLessons(plansDir)) {
      if (!domains.includes(normalizeDomain(p.domain))) continue;
      const score = lessonSimilarity(body, p.text);
      if (score >= threshold && (pending === undefined || score > pending.score)) {
        pending = { p, score };
      }
    }
    return pending ? { pending: pending.p } : undefined;
  }

  /**
   * An agent shares a hard-won lesson (TE-0182): it goes to the inbox as a
   * pending candidate — lessons/<domain>.md changes only when the human
   * accepts. A repeat of an existing line (same normalized text) merges
   * into it and updates its date instead; it needs no gate. Unknown
   * domains are refused — a lesson under a typo teaches nobody.
   */
  async lesson(
    session: Session,
    domain: string,
    text: string,
    source?: string,
  ): Promise<{ domain: string; merged?: number; pending?: number; apps?: string[] }> {
    const d = normalizeDomain(domain);
    if (!d || !text.trim()) throw new TeError("USAGE", "lesson needs a domain and a text");
    // TE-0822: a 'none' answer is not a lesson — exact 'none' and the
    // 'none' before punctuation shape both refuse before anything records
    const noneKind = lessonNoneKind(text);
    if (noneKind === "none") {
      throw new TeError("USAGE", "lesson: 'none' is not a lesson — write the real lesson text");
    }
    if (noneKind === "prefixed") {
      throw new TeError(
        "USAGE",
        `lesson: '${text.trim()}' starts with 'none' — remove the 'none' prefix and write the real lesson text`,
      );
    }
    const src = source?.trim().toUpperCase();
    if (src && !this.index.items.get(src)) {
      throw new TeError("USAGE", `lesson: source '${src}' is not a known item`);
    }
    if (!(await this.knownDomains()).has(d)) {
      throw new InvalidTransitionError(
        `lesson: unknown domain '${d}' — define it first (domains page or a domains: tag on an item)`,
      );
    }
    const plansDir = this.wsr.ws.plansDir;
    const now = this.clock.iso();
    // TE-0786: a lesson learned on an item binds to the item's resolved
    // Apps when its selector declares no apps axis — an explicit apps
    // list, even an empty one, wins and binds to no App.
    let boundApps: string[] | undefined;
    if (src && parseLessonSelector(text)?.scope.apps === undefined) {
      const apps = this.resolvedAppIds(this.index.get(src));
      if (apps.length) {
        boundApps = apps;
        text = appendLessonSelector(text, { scope: { apps } });
      }
    }
    const body = text.trim().replace(/\s*\n\s*/g, " ");
    // TE-0198: every lesson call logs an event — the metrics count how many
    // hard-task submits the session followed with a lesson
    const logLesson = (data?: Record<string, unknown>) =>
      this.store.logEvent({
        ts: this.clock.iso(),
        actor: session.id,
        session: session.id,
        action: "lesson",
        note: `#${d}`,
        ...(data ? { data } : {}),
      });
    const existing = await readLessons(plansDir, d);
    const at = existing.findIndex((l) => lessonKey(l) === lessonKey(body));
    if (at >= 0) {
      await updateLesson(plansDir, d, at + 1, session.id, now, {
        machine: session.machine,
        ...(src ? { basis: { kind: "item", ref: src } } : {}),
      });
      // TE-0430: the accepted line is sighting 1 — every repeat that merges
      // into it is one more. At lesson_promote_after the inbox suggests a
      // guideline draft. A lesson already promoted or dismissed keeps its
      // count but never suggests twice.
      const sighting = await noteLessonSighting(plansDir, d, existing[at], src, now);
      await logLesson({ sightings: sighting.repeats + 1, merged: at + 1 });
      return { domain: d, merged: at + 1 };
    }
    // TE-0186: the same text already pending queues nothing new — the
    // first entry's date refreshes instead
    const dup = (await pendingLessons(plansDir)).find(
      (p) => p.domain === d && lessonKey(p.text) === lessonKey(body),
    );
    if (dup) {
      await touchPendingLesson(plansDir, dup.n, now);
      await logLesson();
      return { domain: d, pending: dup.n };
    }
    // TE-0774: a near-duplicate merges instead of queueing — the same
    // domain plus the domain-free _team file. A live lesson takes the
    // date refresh and a sighting; an open proposal takes the repeat,
    // its session and its source.
    const mergeDomains =
      d === TEAM_LESSON_DOMAIN ? [TEAM_LESSON_DOMAIN] : [d, TEAM_LESSON_DOMAIN];
    const near = await this.lessonMergeMatch(plansDir, mergeDomains, body);
    if (near?.live) {
      const { domain: ld, n: ln, rec } = near.live;
      await updateLesson(plansDir, ld, ln, session.id, now, {
        machine: session.machine,
        ...(src ? { basis: { kind: "item", ref: src } } : {}),
      });
      const sighting = await noteLessonSighting(plansDir, ld, rec.body, src, now, session.id);
      await logLesson({ sightings: sighting.repeats + 1, merged: ln, similar: true });
      return { domain: ld, merged: ln };
    }
    if (near?.pending) {
      const p = await mergePendingLessonRepeat(
        plansDir,
        near.pending.n,
        { session: session.id, source: src },
        now,
      );
      await logLesson({ merged_pending: near.pending.n, repeats: p?.repeats ?? 0 });
      return { domain: near.pending.domain, pending: near.pending.n };
    }
    const n = await recordPendingLesson(plansDir, {
      domain: d,
      text: body,
      by: session.id,
      at: now,
      ...(src ? { source: src } : {}),
    });
    await logLesson(boundApps?.length ? { apps: boundApps } : undefined);
    return { domain: d, pending: n, ...(boundApps?.length ? { apps: boundApps } : {}) };
  }

  /** Pending lesson candidates, newest first — the inbox lists them. */
  async pendingLessons() {
    return pendingLessons(this.wsr.ws.plansDir);
  }

  /**
   * The human settles a pending lesson (TE-0182): approve writes the
   * `- date session — text` line under the candidate's own author; reject
   * only marks the candidate. When the domain is at the lessons_max cap
   * the approve needs `drop` — the number of the existing line to remove
   * so the new one fits. TE-0607 / RL3: a remember proposal carries its
   * kind/see/scope fields onto the stored line's selector suffix, and a
   * proposal with `supersedes` lands as a correction on the named record
   * — the next version of the same `#domain:n` id, never a new line.
   */
  async settleLesson(n: number, verdict: "approved" | "rejected", drop?: number, reason?: string) {
    const plansDir = this.wsr.ws.plansDir;
    const p = await pendingLesson(plansDir, n);
    if (!p) throw new NotFoundError(`no pending lesson #${n}`);
    if (verdict === "approved" && p.supersedes !== undefined) {
      return this.approveLessonUpdate(p, reason);
    }
    if (verdict === "approved") {
      const cap = this.wsr.ws.config.lessons_max;
      const count = (await readLessons(plansDir, p.domain)).length;
      if (count >= cap) {
        if (drop === undefined) {
          throw new ValidationError(
            `lesson #${n}: #${p.domain} holds ${count} lessons (cap ${cap}) — pass drop:<line> to say which it replaces`,
          );
        }
        const removed = await removeLesson(plansDir, p.domain, drop);
        if (removed === null) throw new NotFoundError(`no lesson ${drop} for #${p.domain}`);
      }
      await appendLesson(plansDir, p.domain, p.by, this.pendingBody(p), this.clock.iso(), {
        machine: this.wsr.store.machine,
        basis: p.source
          ? { kind: "item", ref: p.source }
          : { kind: "record", ref: `pending-lesson:${n}` },
      });
    }
    const settled = await settlePendingLesson(plansDir, n, verdict);
    // TE-0407: the settle is a stored value's basis — `why` on the lesson
    // resolves `record:pending-lesson:<n>` to this human decision
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      ...(p.source ? { item: p.source } : {}),
      action: "lesson_settle",
      note: `#${p.domain} lesson candidate #${n} ${verdict}${reason?.trim() ? ` — ${reason.trim()}` : ""}`,
      data: { n, domain: p.domain, verdict, by: p.by, at: p.at, ...(reason?.trim() ? { reason: reason.trim() } : {}) },
    });
    return { pending: n, verdict, domain: p.domain, line: settled?.text };
  }

  /** The stored line's body for an approved candidate — text plus its selector suffix. */
  private pendingBody(p: PendingLesson): string {
    return appendLessonSelector(p.text, this.pendingSelector(p));
  }

  /** The selector a pending candidate's fields declare — undefined when it carries none. */
  private pendingSelector(p: PendingLesson): LessonSelector | undefined {
    const kind = p.kind !== undefined && p.kind !== "lesson" ? p.kind : undefined;
    const scope = p.scope !== undefined && LESSON_SCOPE_AXES.some((a) => p.scope![a]?.length) ? p.scope : {};
    if (kind === undefined && p.see === undefined && !Object.keys(scope).length) return undefined;
    return { ...(kind !== undefined ? { kind } : {}), ...(p.see !== undefined ? { see: p.see } : {}), scope };
  }

  /**
   * Approve a remember proposal that supersedes a stored record (RL3):
   * the proposal's text and selector become the record's next version —
   * a correction line appended to the target's own domain file, so the
   * `#domain:n` id and its version chain stay. The proposal's declared
   * kind/see/scope replace the target's; an absent axis keeps the
   * target's. A retired target stays retired.
   */
  private async approveLessonUpdate(p: PendingLesson, reason?: string) {
    const plansDir = this.wsr.ws.plansDir;
    const target = await this.recordEntryByRef(p.supersedes!);
    if (!target) {
      throw new NotFoundError(`no record '${p.supersedes}' to update — it may have been removed`);
    }
    if (target.rec.fields.retired !== undefined) {
      throw new InvalidTransitionError(`record ${p.supersedes} is retired — unretire is not supported; propose a new record instead`);
    }
    const targetSel = parseLessonSelector(liveBody(target.rec));
    const scope: LessonScope = { ...(targetSel?.scope ?? {}) };
    for (const axis of LESSON_SCOPE_AXES) {
      const ids = p.scope?.[axis];
      if (ids !== undefined) {
        if (ids.length) scope[axis] = [...ids] as never;
        else delete scope[axis];
      }
    }
    const kind = p.kind !== undefined && p.kind !== "lesson" ? p.kind : targetSel?.kind;
    const see = p.see ?? targetSel?.see;
    let correct = p.text.trim().replace(/\s*\n\s*/g, " ") + lessonSelectorSuffix({ kind, see, scope });
    const retired = lessonRetiredOf(target.rec.body);
    if (retired !== undefined) correct += ` (retired: ${retired})`;
    const of = lessonBodyRest(target.rec.body);
    if (of.includes('"')) {
      throw new ValidationError(`record ${p.supersedes} text contains a quote — the supersede line cannot name it; retire it and propose a new record`);
    }
    // the correction format splits correct/reason at the last " — " — a
    // proposal text holding one would land truncated as the live value
    if (p.text.includes(" — ")) {
      throw new ValidationError(`proposal #${p.n} text holds " — " — the supersede format cannot carry it; edit the proposal or retire ${p.supersedes} and propose a new record`);
    }
    const now = this.clock.iso();
    const body = correctionBody(of, correct, reason?.trim() || undefined, "human", now);
    await appendLessonCorrection(plansDir, target.domain, body, {
      at: now,
      actor: { session: "human", machine: this.wsr.store.machine },
      basis: { kind: "record", ref: `pending-lesson:${p.n}` },
    });
    const settled = await settlePendingLesson(plansDir, p.n, "approved");
    await this.store.logEvent({
      ts: now,
      actor: "human",
      action: "lesson_settle",
      note: `#${p.domain} lesson candidate #${p.n} approved — ${p.supersedes} → v${lessonRecordVersion(target.rec) + 1}`,
      data: { n: p.n, domain: p.domain, verdict: "approved", by: p.by, at: p.at, supersedes: p.supersedes },
    });
    return { pending: p.n, verdict: "approved" as const, domain: p.domain, line: settled?.text, updated: p.supersedes };
  }

  /**
   * An agent proposes a memory record of any kind (TE-0607 / RL3):
   * POST /agent/remember lands it in the pending-lesson queue — never
   * live before the human approves. No claim is needed; the proposing
   * session is recorded as the candidate's author. A text equal to a
   * live or pending record is refused with that record's id.
   */
  async remember(
    session: Session,
    a: {
      text: string;
      kind?: string;
      domain?: string;
      see?: string;
      scope?: LessonScope;
      supersedes?: string;
    },
  ) {
    const plansDir = this.wsr.ws.plansDir;
    const body = a.text.trim().replace(/\s*\n\s*/g, " ");
    if (!body) throw new TeError("USAGE", "remember needs a text");
    const kind = (a.kind ?? "lesson").trim().toLowerCase();
    if (!(LESSON_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(`remember kind '${a.kind}' — one of ${LESSON_KINDS.join(", ")}`);
    }
    const d = normalizeDomain(a.domain ?? TEAM_LESSON_DOMAIN);
    if (d !== TEAM_LESSON_DOMAIN && !(await this.knownDomains()).has(d)) {
      throw new InvalidTransitionError(
        `remember: unknown domain '${d}' — define it first (domains page or a domains: tag on an item)`,
      );
    }
    // TE-0786: no apps axis → the session's claimed item(s) bind their
    // resolved Apps; an explicit apps list, even an empty one, wins.
    let boundApps: string[] | undefined;
    let scope = a.scope;
    if (scope?.apps === undefined) {
      const apps = this.sessionClaimAppIds(session);
      if (apps.length) {
        boundApps = apps;
        scope = { ...(scope ?? {}), apps };
      }
    }
    const selector = lessonSelectorInput({
      kind: kind === "lesson" ? undefined : kind,
      see: a.see,
      scope,
    });
    let supersedes: string | undefined;
    if (a.supersedes !== undefined) {
      const ref = a.supersedes.trim();
      const target = await this.recordEntryByRef(ref);
      if (!target) throw new NotFoundError(`remember supersedes: no record '${ref}'`);
      if (target.rec.fields.retired !== undefined) {
        throw new InvalidTransitionError(`remember supersedes: record ${ref} is retired`);
      }
      supersedes = `#${target.domain}:${target.n}`;
    }
    // a text equal to a live or pending record is refused with that id
    const key = memoryTextKey(body);
    for (const f of await readdir(join(plansDir, "lessons")).catch(() => [] as string[])) {
      if (!f.endsWith(".md")) continue;
      const dom = f.slice(0, -3);
      for (const { n, rec } of await lessonEntries(plansDir, dom)) {
        if (rec.fields.retired !== undefined) continue;
        if (memoryTextKey(lessonTextOf(liveBody(rec))) === key) {
          throw new ConflictError(`remember: duplicate of #${dom}:${n}`);
        }
      }
    }
    for (const p of await pendingLessons(plansDir)) {
      if (memoryTextKey(p.text) === key) {
        throw new ConflictError(`remember: duplicate of pending lesson #${p.n}`);
      }
    }
    // TE-0774: a near-duplicate merges instead of queueing — inside the
    // proposal's domain and the domain-free _team file only, and never
    // for a supersedes proposal (it names its target on purpose). A live
    // record takes a sighting; an open proposal takes the repeat and the
    // proposing session.
    if (supersedes === undefined) {
      const now0 = this.clock.iso();
      const mergeDomains =
        d === TEAM_LESSON_DOMAIN ? [TEAM_LESSON_DOMAIN] : [d, TEAM_LESSON_DOMAIN];
      const near = await this.lessonMergeMatch(plansDir, mergeDomains, body);
      if (near?.live) {
        const merged = `#${near.live.domain}:${near.live.n}`;
        const sighting = await noteLessonSighting(
          plansDir,
          near.live.domain,
          near.live.rec.body,
          undefined,
          now0,
          session.id,
        );
        await this.store.logEvent({
          ts: now0,
          actor: session.id,
          session: session.id,
          action: "remember",
          note: `near-duplicate of ${merged}`,
          data: { merged, domain: d, kind, sightings: sighting.repeats + 1 },
        });
        return { merged, domain: near.live.domain, kind };
      }
      if (near?.pending) {
        const merged = `pending #${near.pending.n}`;
        const p = await mergePendingLessonRepeat(
          plansDir,
          near.pending.n,
          { session: session.id },
          now0,
        );
        await this.store.logEvent({
          ts: now0,
          actor: session.id,
          session: session.id,
          action: "remember",
          note: `near-duplicate of ${merged}`,
          data: { merged, domain: d, kind, repeats: p?.repeats ?? 0 },
        });
        return { merged, pending: near.pending.n, domain: near.pending.domain, kind };
      }
    }
    const now = this.clock.iso();
    const n = await recordPendingLesson(plansDir, {
      domain: d,
      text: body,
      by: session.id,
      at: now,
      kind,
      ...(selector?.see !== undefined ? { see: selector.see } : {}),
      ...(selector !== undefined && LESSON_SCOPE_AXES.some((x) => selector.scope[x]?.length)
        ? { scope: selector.scope }
        : {}),
      ...(supersedes !== undefined ? { supersedes } : {}),
    });
    await this.store.logEvent({
      ts: now,
      actor: session.id,
      session: session.id,
      action: "remember",
      note: `#${d} ${kind} candidate #${n}`,
      data: {
        n,
        domain: d,
        kind,
        ...(supersedes !== undefined ? { supersedes } : {}),
        ...(boundApps?.length ? { apps: boundApps } : {}),
      },
    });
    return { pending: n, domain: d, kind, ...(boundApps?.length ? { apps: boundApps } : {}) };
  }

  /** The `#domain:n` (or `domain:n`) record a ref names — retired included. */
  private async recordEntryByRef(
    ref: string,
  ): Promise<{ domain: string; n: number; rec: KernelRecord } | undefined> {
    const parts = parseRuleRef(ref);
    if (!parts) return undefined;
    const domain = normalizeDomain(parts.domain);
    for (const { n, rec } of await lessonEntries(this.wsr.ws.plansDir, domain)) {
      if (n === parts.n) return { domain, n, rec };
    }
    return undefined;
  }

  /** One record's view for `te memory show` / the domains page — diff included when superseded. */
  private memoryRecordView(
    domain: string,
    n: number,
    rec: KernelRecord,
  ): MemoryRecordView {
    const kind = String(rec.fields.kind ?? "lesson");
    const scope = rec.fields.scope as LessonScope | undefined;
    const see = rec.fields.see !== undefined ? String(rec.fields.see) : undefined;
    const retired = rec.fields.retired !== undefined ? String(rec.fields.retired) : undefined;
    const stored = lessonBodyRest(rec.body);
    const live = lessonBodyRest(liveBody(rec));
    // TE-0587 / MM5: review_by = confirm date + memory_review_after —
    // past it the record still delivers, marked (unconfirmed)
    const reviewMs = this.memoryReviewAfterMs();
    const atMs = Date.parse(rec.at);
    const unconfirmed =
      reviewMs > 0 &&
      (kind === "preference" || kind === "fact") &&
      retired === undefined &&
      Number.isFinite(atMs) &&
      this.clock.now() - atMs > reviewMs;
    return {
      id: `#${domain}:${n}`,
      domain,
      n,
      kind,
      version: lessonRecordVersion(rec),
      text: lessonTextOf(liveBody(rec)),
      ...(scope !== undefined && LESSON_SCOPE_AXES.some((a) => scope[a]?.length) ? { scope } : {}),
      ...(see !== undefined ? { see } : {}),
      at: rec.at,
      ...(retired !== undefined ? { retired } : {}),
      ...(unconfirmed ? { unconfirmed: true } : {}),
      ...(stored !== live ? { diff: { from: stored, to: live } } : {}),
    };
  }

  /** Every lesson-file record — live and retired — for `te memory list` and the domains page. */
  async memoryRecords(kind?: string): Promise<MemoryRecordView[]> {
    const plansDir = this.wsr.ws.plansDir;
    const out: MemoryRecordView[] = [];
    for (const f of await readdir(join(plansDir, "lessons")).catch(() => [] as string[])) {
      if (!f.endsWith(".md")) continue;
      const domain = f.slice(0, -3);
      for (const { n, rec } of await lessonEntries(plansDir, domain)) {
        const view = this.memoryRecordView(domain, n, rec);
        if (kind === undefined || view.kind === kind) out.push(view);
      }
    }
    return out;
  }

  /** Pending candidates with their display fields resolved — the inbox card and `te memory list` read this. */
  async pendingLessonViews(): Promise<PendingLessonView[]> {
    const out: PendingLessonView[] = [];
    for (const p of await pendingLessons(this.wsr.ws.plansDir)) {
      const sel = parseLessonSelector(p.text);
      const kind = p.kind ?? sel?.kind ?? "lesson";
      const scope = p.scope ?? sel?.scope;
      const see = p.see ?? sel?.see;
      let update: PendingLessonView["update"];
      if (p.supersedes !== undefined) {
        const target = await this.recordEntryByRef(p.supersedes);
        if (target) {
          update = {
            id: `#${target.domain}:${target.n}`,
            version: lessonRecordVersion(target.rec) + 1,
            from: lessonTextOf(liveBody(target.rec)),
            to: p.text,
          };
        }
      }
      out.push({
        ...p,
        kind,
        ...(scope !== undefined && LESSON_SCOPE_AXES.some((a) => scope[a]?.length) ? { scope } : {}),
        ...(see !== undefined ? { see } : {}),
        ...(update !== undefined ? { update } : {}),
      });
    }
    return out;
  }

  /**
   * `te memory show <id>`: a `#domain:n` record prints its kind, version,
   * scope, see and text — plus the `- old` / `+ new` diff when a
   * supersede chain changed it — or a pending candidate's proposal.
   */
  async memoryShow(id: string): Promise<MemoryShowView | undefined> {
    const ref = id.trim();
    if (/^\d+$/.test(ref)) {
      const p = await pendingLesson(this.wsr.ws.plansDir, Number(ref));
      if (!p) return undefined;
      const view = (await this.pendingLessonViews()).find((x) => x.n === p.n);
      return { pending: view ?? p };
    }
    const entry = await this.recordEntryByRef(ref);
    if (!entry) return undefined;
    return { record: this.memoryRecordView(entry.domain, entry.n, entry.rec) };
  }

  /** The human edits a pending candidate's text before settling it (RL3). */
  async editPendingLesson(n: number, text: string) {
    const plansDir = this.wsr.ws.plansDir;
    const body = text.trim().replace(/\s*\n\s*/g, " ");
    if (!body) throw new ValidationError("memory edit needs a non-empty text");
    const p0 = await pendingLesson(plansDir, n);
    if (!p0) throw new NotFoundError(`no pending lesson #${n}`);
    const p = await updatePendingLessonText(plansDir, n, body);
    if (!p) throw new NotFoundError(`no pending lesson #${n}`);
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      action: "lesson_edit",
      note: `#${p.domain} lesson candidate #${n} edited`,
      data: { n, domain: p.domain },
    });
    return { pending: n, text: body };
  }

  /**
   * The human retires a record (RL3): the stored line keeps its bytes
   * plus the ` (retired: <reason>)` mark — it is never delivered again,
   * and GET /agent/rule/<id> still prints it marked retired.
   */
  async retireRecord(id: string, reason: string) {
    const ref = id.trim();
    const why = reason.trim();
    if (!why) throw new ValidationError("memory retire needs a reason");
    const entry = await this.recordEntryByRef(ref);
    if (!entry) throw new NotFoundError(`no record '${id}'`);
    if (entry.rec.fields.retired !== undefined) {
      throw new InvalidTransitionError(`record ${ref} is already retired`);
    }
    const r = await retireLesson(this.wsr.ws.plansDir, entry.domain, entry.n, why);
    if (r === null) throw new NotFoundError(`no record '${id}'`);
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      action: "memory_retire",
      note: `${r} — ${why}`,
      data: { id: r, reason: why },
    });
    return { id: r, retired: why };
  }

  /**
   * The human confirms a memory past its review_by (TE-0587 / MM5): the
   * record's confirm date moves to now — the same write a submit's
   * lessons_used does — clearing the (unconfirmed) mark and the
   * memory_review finding. Preferences and facts only: domain lessons
   * keep the lessons_used/stale rule.
   */
  async confirmMemory(id: string) {
    const ref = id.trim();
    const entry = await this.recordEntryByRef(ref);
    if (!entry) throw new NotFoundError(`no memory '${id}'`);
    if (entry.rec.fields.retired !== undefined) {
      throw new InvalidTransitionError(`record ${ref} is already retired`);
    }
    const kind = String(entry.rec.fields.kind ?? "lesson");
    if (kind !== "preference" && kind !== "fact") {
      throw new ValidationError(`memory confirm applies to preferences and facts — ${ref} is a ${kind}`);
    }
    const ok = await updateLesson(this.wsr.ws.plansDir, entry.domain, entry.n, "human", this.clock.iso(), {
      machine: this.wsr.store.machine,
    });
    if (!ok) throw new NotFoundError(`no memory '${id}'`);
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      action: "memory_confirm",
      note: ref,
      data: { id: ref },
    });
    return { id: ref };
  }

  /**
   * TE-0787: the bind-apps scan — every live lesson-file record (lesson,
   * rule, preference, fact) and every live decision that carries no apps
   * binding becomes a proposal when its source item resolves Apps: a
   * lesson's `item:` basis, a decision's `item:` frontmatter. `unbound`
   * counts the records with no apps axis and no proposal — no source
   * item, a cross-workspace ref, or an item that resolves no App.
   * Read-only: the human reviews the list, then --apply writes it.
   */
  async bindAppsProposals(): Promise<{ proposals: BindAppsProposal[]; unbound: number }> {
    const proposals: BindAppsProposal[] = [];
    let unbound = 0;
    const propose = (ref: string, kind: string, itemRef: string | undefined, text: string) => {
      let item: string | undefined;
      if (itemRef !== undefined) {
        try {
          const p = parseItemRef(itemRef);
          if (p.workspace === undefined) item = p.id;
        } catch {
          /* not an item ref — no proposal */
        }
      }
      const apps = item !== undefined ? this.resolvedAppIds(this.index.get(item)) : [];
      if (apps.length === 0) {
        unbound += 1;
        return;
      }
      proposals.push({ ref, kind, apps, item: item!, text });
    };
    const plansDir = this.wsr.ws.plansDir;
    for (const f of await readdir(join(plansDir, "lessons")).catch(() => [] as string[])) {
      if (!f.endsWith(".md")) continue;
      const domain = f.slice(0, -3);
      for (const { n, rec } of await liveLessonEntries(plansDir, domain)) {
        const scope = parseLessonScope(liveBody(rec));
        if (scope?.apps?.length) continue;
        const kind = String(rec.fields.kind ?? "lesson");
        propose(
          `#${domain}:${n}`,
          kind,
          rec.basis?.kind === "item" ? rec.basis.ref : undefined,
          lessonTextOf(liveBody(rec)),
        );
      }
    }
    for (const d of this.index.decisions.values()) {
      const apps = d.meta.apps;
      if (Array.isArray(apps) && apps.length) continue;
      // a superseded decision is not live — its correction carries the value
      if (recordOfDecision(d).fields.superseded === true) continue;
      propose(d.meta.id, "decision", d.meta.item, d.meta.title);
    }
    return { proposals, unbound };
  }

  /**
   * TE-0787: write the human-confirmed bindings. Each entry names a
   * `#domain:n` lesson-file record or a D-id plus the App ids to bind —
   * a lesson-file record gains the apps axis on its selector suffix, a
   * decision gains `apps:` on its frontmatter. The record's visible text
   * never changes: the lesson selector is metadata, the decision body is
   * byte-identical. One bad entry fails alone; the rest still apply.
   */
  async bindAppsApply(
    entries: { ref?: unknown; kind?: unknown; apps?: unknown }[],
  ): Promise<{ bound: { ref: string; apps: string[] }[]; failed: { ref: string; error: string }[] }> {
    if (!Array.isArray(entries)) throw new ValidationError("bind-apps needs {entries: [...]}");
    const jobs: { ref: string; kind: string; apps: string[]; decision: boolean }[] = [];
    const failed: { ref: string; error: string }[] = [];
    for (const e of entries) {
      const ref = typeof e?.ref === "string" ? e.ref.trim() : "";
      const kind = typeof e?.kind === "string" ? e.kind.trim() : "";
      const apps = [
        ...new Set(
          (Array.isArray(e?.apps) ? e.apps : [])
            .map((a) => String(a).trim())
            .filter(Boolean),
        ),
      ];
      if (!ref || !apps.length) {
        failed.push({ ref: ref || "?", error: "needs a ref and a non-empty apps list" });
        continue;
      }
      const decision = kind === "decision" || (kind === "" && this.index.decisions.has(ref));
      if (!decision && !parseRuleRef(ref)) {
        failed.push({ ref, error: `'${ref}' is not a #domain:n record or a decision id` });
        continue;
      }
      jobs.push({ ref, kind, apps, decision });
    }
    if (!jobs.length) return { bound: [], failed };
    return this.store.enqueue(async () => {
      const bound: { ref: string; apps: string[] }[] = [];
      const touched = new Set<string>();
      for (const j of jobs) {
        try {
          if (j.decision) {
            await this.bindDecisionApps(j.ref, j.apps);
            touched.add(join("decisions", `${j.ref}.md`));
          } else {
            const parts = parseRuleRef(j.ref)!;
            const domain = normalizeDomain(parts.domain);
            await this.bindLessonApps(domain, parts.n, j.apps);
            touched.add(join("lessons", `${domain}.md`));
          }
          bound.push({ ref: j.ref, apps: j.apps });
        } catch (err) {
          failed.push({ ref: j.ref, error: (err as Error).message });
        }
      }
      if (bound.length) {
        const ev = await this.store.logEvent({
          ts: this.clock.iso(),
          actor: "human",
          action: "memory_bind_apps",
          note: `${bound.length} record(s) bound to Apps`,
          data: { bound: bound.length, failed: failed.length },
        });
        this.store.onEvent?.(ev);
        await this.store.commitPlanFiles(
          [...touched, join("events", this.wsr.store.machine, eventFileName(ev.ts))],
          `te: memory bind-apps — ${bound.length} record(s)`,
        );
      }
      return { bound, failed };
    });
  }

  /**
   * TE-0787: the apps axis onto one stored lesson-file line — the
   * ` (for …)` selector gains `apps:[…]`, every other axis and the
   * record's prose keep their bytes. The line keeps its `- <at>
   * <session> — ` prefix and its te:rec trailer.
   */
  private async bindLessonApps(domain: string, n: number, apps: string[]): Promise<void> {
    const rel = join("lessons", `${domain}.md`);
    const abs = join(this.wsr.ws.plansDir, rel);
    const text = await readFile(abs, "utf8");
    const lines = text.split("\n");
    let seen = 0;
    const idx = lines.findIndex((l) => l.startsWith("- ") && ++seen === n);
    if (idx < 0) throw new NotFoundError(`no lesson record #${domain}:${n}`);
    if (lessonRetiredOf(lines[idx]) !== undefined) {
      throw new InvalidTransitionError(`record #${domain}:${n} is retired`);
    }
    const m = /(\s*<!--\s*te:rec\s+.*?-->\s*)$/.exec(lines[idx]);
    const core = (m ? lines[idx].slice(0, m.index) : lines[idx]).trimEnd();
    const next = appendLessonSelector(core, { scope: { apps } });
    lines[idx] = m ? `${next} ${m[1].trim()}` : next;
    await writeFileAtomic(abs, lines.join("\n"));
  }

  /**
   * TE-0787: `apps:` onto one decision's frontmatter — the meta gains
   * the ids (union with any already stored), the body re-serializes
   * byte-identical, and the index entry refreshes in place.
   */
  private async bindDecisionApps(id: string, apps: string[]): Promise<void> {
    const d = this.index.decisions.get(id);
    if (!d) throw new NotFoundError(`no decision ${id}`);
    const doc = parseMarkdown(await readFile(d.path, "utf8"), DecisionMeta, d.path);
    const cur = Array.isArray(doc.meta.apps) ? (doc.meta.apps as unknown[]).map(String) : [];
    (doc.meta as Record<string, unknown>).apps = [...new Set([...cur, ...apps])];
    const text = serializeMarkdown(doc);
    await writeFileAtomic(d.path, text);
    this.index.decisions.set(id, {
      meta: doc.meta,
      sections: doc.sections,
      path: d.path,
    });
  }

  /**
   * A submit's lessons_used (TE-0406): each entry names a lesson that
   * helped — `#domain:n` for the `- ` line, or the lesson text (a brief
   * line's `[#domain] <date> <session> — <text> (prov)` paste works too,
   * the provenance tail is ignored). A use moves the line's confirm date
   * to now through updateLesson — the same write the harvest merge does.
   * Returns the entries that matched nothing.
   */
  private async confirmLessonsUsed(
    session: Session,
    id: string,
    entries: string[],
  ): Promise<string[]> {
    const plansDir = this.wsr.ws.plansDir;
    const now = this.clock.iso();
    const prov = { machine: session.machine, basis: { kind: "item" as const, ref: id } };
    const domains = (await readdir(join(plansDir, "lessons")).catch(() => [] as string[]))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3));
    const confirmed: string[] = [];
    const unresolved: string[] = [];
    for (const raw of entries) {
      const entry = raw.trim();
      if (!entry) continue;
      const m = /^#?([a-z0-9_-]+)[#:](\d+)$/i.exec(entry);
      let hit = false;
      if (m) {
        const dom = normalizeDomain(m[1]);
        hit = dom !== "" && (await updateLesson(plansDir, dom, Number(m[2]), session.id, now, prov));
        if (hit) confirmed.push(`#${dom}:${m[2]}`);
      } else {
        // a text entry may carry the brief provenance tail — retry without it
        const bare = entry.replace(/\s+\([^()]*\)\s*$/, "");
        outer: for (const dom of domains) {
          const lines = await readLessons(plansDir, dom);
          for (const [i, l] of lines.entries()) {
            if (lessonKey(l) === lessonKey(entry) || lessonKey(l) === lessonKey(bare)) {
              await updateLesson(plansDir, dom, i + 1, session.id, now, prov);
              confirmed.push(`#${dom}:${i + 1}`);
              hit = true;
              break outer;
            }
          }
        }
      }
      if (!hit) unresolved.push(entry);
    }
    if (confirmed.length) {
      const ev = await this.store.logEvent({
        ts: now,
        actor: session.id,
        session: session.id,
        item: id,
        action: "lesson_used",
        note: confirmed.join(", "),
      });
      this.store.onEvent?.(ev);
    }
    return unresolved;
  }

  /**
   * An agent updates one section of a repo's context card
   * (repos/<repo>.context.md, GL-0355) — e.g. a build command that
   * turned out wrong. The daemon writes it and logs the event.
   */
  async repoContext(session: Session, repo: string, section: string, text: string) {
    if (!repo?.trim() || !section?.trim() || !text?.trim()) {
      throw new ValidationError("repo_context needs a repo, a section and a text");
    }
    await writeRepoContext(this.wsr.ws.root, repo.trim(), section, text);
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: session.id,
      session: session.id,
      action: "repo_context",
      note: `${repo.trim()} — ${section.trim()}`,
    });
    return { repo: repo.trim(), section: section.trim() };
  }

  /**
   * GF4: the code map per touched repo that has a graphify graph — the
   * main symbols in the touched files, their callers outside Touches and
   * the test files that call them. Empty when no touched repo has a
   * graph, so the brief stays byte-identical (TE-0751).
   */
  private async codeMapsOf(touches: Touch[]): Promise<CodeMap[] | undefined> {
    const byRepo = new Map<string, string[]>();
    for (const t of touches) {
      const repo = t.repo || basename(this.wsr.ws.root);
      (byRepo.get(repo) ?? byRepo.set(repo, []).get(repo)!).push(t.path);
    }
    const out: CodeMap[] = [];
    for (const [repo, paths] of byRepo) {
      const dir = this.repoDir(repo);
      if (!dir) continue;
      const map = await buildCodeMap(repo, dir, paths);
      if (map) out.push(map);
    }
    return out.length ? out : undefined;
  }

  /** Context cards for the repos named in an item's Touches. For `brief`. */
  private async repoContextsOf(it: IndexedItem): Promise<{ repo: string; text: string }[]> {
    const repos = new Set(
      (await this.touchesOf(it)).map((t) => t.repo).filter((r): r is string => Boolean(r)),
    );
    const out: { repo: string; text: string }[] = [];
    for (const repo of repos) {
      const text = await readRepoContext(this.wsr.ws.root, repo);
      if (text) out.push({ repo, text });
    }
    return out;
  }

  /**
   * Lessons for these item domains — newest first (the date each line
   * starts with), at most `limit`. For `brief`.
   */
  async lessonsFor(domains: string[], limit = 10): Promise<string[]> {
    const all: { date: string; line: string }[] = [];
    for (const d of domains) {
      // live view: a corrected lesson shows its live text + mark (TE-0388)
      for (const l of await liveLessons(this.wsr.ws.plansDir, d)) {
        const date = /^(\d{4}-\d{2}-\d{2})\s/.exec(l)?.[1] ?? "";
        all.push({ date, line: `[#${d}] ${l}` });
      }
    }
    return all
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, limit)
      .map((x) => x.line);
  }

  /**
   * An item's rejected `## Thoughts` records — the options it weighed and
   * dropped, `option — reason` (TE-0405: a similar done item's rejected
   * options are context for the next agent). Reads the overlay task file
   * when the item file holds no section.
   */
  private async rejectedOptionsOf(it: IndexedItem): Promise<string[]> {
    const stream = streamOfSection("Thoughts", this.index.packOf(it));
    if (!stream) return [];
    let body = it.sections.find((s) => s.heading.toLowerCase() === "thoughts")?.body ?? "";
    if (!body.trim() && this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      const src = await resolveSource(this.wsr.ws.root, it.meta.id, it.meta.source);
      body = src ? (sectionBody(src.text, "Thoughts") ?? "") : "";
    }
    if (!body.trim()) return [];
    return liveRecords(stream.id, body, it.meta.id, this.index.packOf(it))
      .filter((r) => r.fields.verdict === "rejected")
      .map((r) => `${r.fields.option} — ${r.fields.reason}`);
  }

  /** Every lessons file, for the domains page: domain → its lines. */
  async allLessons(): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {};
    let files: string[] = [];
    try {
      files = await readdir(join(this.wsr.ws.plansDir, "lessons"));
    } catch {
      return out;
    }
    for (const f of files.filter((x) => x.endsWith(".md"))) {
      const lines = await readLessons(this.wsr.ws.plansDir, f.slice(0, -3));
      if (lines.length) out[f.slice(0, -3)] = lines;
    }
    return out;
  }

  /** Human deletes lesson number `n` (1-based) of a domain. */
  async deleteLesson(domain: string, n: number) {
    const removed = await removeLesson(this.wsr.ws.plansDir, domain, n);
    if (removed === null) throw new NotFoundError(`no lesson ${n} for #${domain}`);
    return { removed };
  }

  /**
   * Keyword-based suggestions: for each non-archived item, domains whose
   * keywords occur in its title / task file / simple text and that it
   * doesn't have yet. Nothing is changed.
   */
  async suggestDomains(): Promise<
    Array<{ id: string; title: string; current: string[]; add: string[] }>
  > {
    const defs = await this.store.currentDomains();
    const out: Array<{ id: string; title: string; current: string[]; add: string[] }> = [];
    for (const it of this.index.items.values()) {
      if (it.meta.archived) continue;
      let text = "";
      if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
        const src = await resolveSource(this.wsr.ws.root, it.meta.id, it.meta.source);
        if (src) text = stripFrontmatter(src.text);
      } else {
        text = it.sections.map((s) => s.body).join("\n");
      }
      const touches = text.match(/^\**touches:?\**:?.*$/im)?.[0] ?? "";
      const body = text.replace(/^#.*$/m, ""); // the title line counts as strong already
      const lead = body
        .split(/\n\s*\n/)
        .filter((p) => p.trim())
        .slice(0, 2)
        .join("\n");
      // the file name, not its folder: the folder is the project, already shown
      const fileName = (it.meta.source ?? "").split("/").pop() ?? "";
      const strong = [it.meta.title, it.meta.legacy_id ?? "", fileName, touches].join("\n");
      const add = rankDomains({ strong, lead, body }, defs).filter(
        (d) => !it.meta.domains.includes(d),
      );
      if (add.length)
        out.push({ id: it.meta.id, title: it.meta.title, current: it.meta.domains, add });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Apply suggestions (only adds — never removes a domain). */
  async applySuggestions(ids?: string[]) {
    const all = await this.suggestDomains();
    const pick = ids ? all.filter((s) => ids.includes(s.id)) : all;
    for (const s of pick) await this.setDomains(s.id, [...s.current, ...s.add], "human");
    return { items: pick.length, added: pick.reduce((n, s) => n + s.add.length, 0) };
  }

  /**
   * TE-0250: the follow-up form's opening values — a default title naming
   * the source item, its project (a follow-up stays in the source's
   * project, not the workspace default), and the first domain suggestions:
   * the source item's own domains, then what the inference vocabulary finds
   * in the default title and the source's summary. Editable in the form;
   * propose still validates at the end.
   */
  async followupHints(id: string): Promise<{ title: string; project: string | null; domains: string[] }> {
    const it = this.item(id);
    const title = `follow-up on ${it.meta.id}: ${it.meta.title}`;
    const lead =
      it.sections.find((s) => s.heading.toLowerCase() === "summary")?.body ?? "";
    const defs = await this.store.currentDomains();
    const inferred = rankDomains({ strong: title, lead, body: "" }, defs);
    return {
      title,
      project: it.meta.project ?? null,
      domains: normalizeDomains([...it.meta.domains, ...inferred]),
    };
  }

  item(id: string): IndexedItem {
    const it = this.index.getInsensitive(id);
    if (!it) throw new NotFoundError(`item ${id} not found`).withNext(`query {status:"${READY_STATUS}"}`);
    return it;
  }

  /**
   * TE-0861: the links one local App declares, each composed at read time
   * with the producer's read projection. `read` is the caller's policy-checked
   * reader (AppAccess) — this object holds no foreign index, so it can
   * neither widen a grant nor reach an owner document. Read-only: no
   * store call, no Touches, hook, skill or policy comes from a link.
   */
  linkedApps(appId: string, read: ProducerRead): ComposedAppLink[] {
    const node = appNode(this.index, appId);
    if (!node) throw new NotFoundError(`app ${appId} not found`);
    return appLinkOverlays(`${this.wsr.ws.name}:${node.meta.id}`, node.meta).map((o) =>
      composeAppLink(o, read),
    );
  }

  /**
   * TE-0874: the human's two-workspace App-link write. The route owns the
   * human-only gate; this operation owns target resolution and delegates the
   * validated two-file transaction to the links helper.
   */
  async linkApps(input: AppLinkWriteInput): Promise<AppLinkWriteResult> {
    if (!this.workspaces) {
      throw new ConflictError("App links need the daemon workspace registry");
    }
    const targetRef = parseAppRef(input.target);
    const entries = [...this.workspaces.entries()];
    const producerEntry = entries.find(([name]) => sameWorkspaceName(name, targetRef.workspace));
    if (!producerEntry) {
      throw new NotFoundError(`workspace '${targetRef.workspace}' is not registered on this machine`);
    }
    const consumerWorkspace =
      entries.find(([, wsr]) => wsr === this.wsr)?.[0] ?? this.wsr.ws.name;
    const result = await writeAppLink({
      consumer: this.wsr,
      consumerWorkspace,
      producer: producerEntry[1],
      producerWorkspace: producerEntry[0],
      workspaces: this.workspaces,
      input,
    });
    // TE-0875: in an open producer workspace every stored part already reaches
    // the consumer, so the result never reports unpublished content nor
    // suggests a publish command. A private (or non-boolean private) producer
    // keeps the grant answer unchanged.
    if (!producerWorkspaceClosed(producerEntry[1].store.idx)) {
      result.producer.published = true;
      delete result.publish_command;
    }
    return result;
  }

  // ---- mandates (TE-0593 / DC4) ------------------------------------------

  private _mandates?: MandateBook;
  /** The workspace's mandate records — mandates/M-NNNN.json in the plans repo. */
  get mandates(): MandateBook {
    return (this._mandates ??= new MandateBook(this.wsr.ws.plansDir, this.clock));
  }

  /**
   * Commit mandate files synchronously. Mandate writes are synchronous by
   * design (the human action path reads them back at once), and the daemon
   * start cannot await the store's async commit queue before it serves.
   */
  private commitMandateFilesSync(ids: string[], message: string): void {
    const plansDir = this.wsr.ws.plansDir;
    const gitRun = (cwd: string, args: string[]): string =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    let repoRoot: string;
    try {
      repoRoot = gitRun(plansDir, ["rev-parse", "--show-toplevel"]).trim();
      if (!repoRoot) return;
    } catch {
      return; // no plans repo — the file write is the whole record here
    }
    try {
      const run = (args: string[]): string => gitRun(repoRoot, args);
      const rels = ids.map((id) => relative(repoRoot, join(plansDir, "mandates", `${id}.json`)));
      run(["add", "--", ...rels]);
      if (!this.wsr.ws.config.commit) return;
      const staged = new Set(run(["diff", "--cached", "--name-only"]).split("\n").filter(Boolean));
      const ours = rels.filter((p) => staged.has(p));
      if (!ours.length) return;
      run(["commit", "-m", message, "--", ...ours]);
    } catch (e) {
      process.stderr.write(
        `teamengaged: mandate commit failed: ${String((e as Error).message ?? e).split("\n")[0]}\n`,
      );
    }
  }

  /**
   * TE-0800: the names the app:/group: dispatch-selector targets match —
   * every resolved App's declared keys (node id, repo, aliases;
   * lowercased — the case rule converts, never refuses), plus the
   * workspace `app_groups` (TE-0797) whose member list names one of
   * those Apps. The stripped RunItems the mandate scope match, the
   * mandate preview and the dispatcher's board build all carry it.
   */
  appSelectorScope(it: IndexedItem): { apps?: string[]; app_groups?: string[] } {
    const ids = it.resolved_apps ?? [];
    if (!ids.length) return {};
    const names = new Set<string>();
    for (const id of ids) {
      const node =
        this.index.items.get(id) ??
        this.index.duplicateNodes.find((d) => d.meta.id === id);
      const pack = node ? this.index.packOf(node) : undefined;
      if (node && pack) {
        for (const k of keyValues(pack, node.meta)) names.add(k.toLowerCase());
      } else {
        names.add(id.toLowerCase());
      }
    }
    // app_groups lands with TE-0797's workspace.yaml field — until the
    // config declares it the read answers undefined and group: matches
    // nothing, the same dormant answer the apps pack absent gives
    const groups = (
      this.wsr.ws.config as typeof this.wsr.ws.config & {
        app_groups?: Record<string, string[]>;
      }
    ).app_groups;
    const members = new Set(ids.map((id) => id.toLowerCase()));
    const app_groups = groups
      ? [
          ...new Set(
            Object.keys(groups)
              .filter((g) => (groups[g] ?? []).some((m) => members.has(m.toLowerCase())))
              .map((g) => g.toLowerCase()),
          ),
        ].sort()
      : [];
    return {
      apps: [...names].sort(),
      ...(app_groups.length ? { app_groups } : {}),
    };
  }

  /**
   * TE-0799: node id → the names an `app_policies` key may use (id +
   * aliases) — the same lookup the TE-0797 fold reads. Self-contained so
   * the tier/review gate never waits on a sibling task's helper.
   */
  private dispatchPolicyNames(nodeId: string): string[] {
    const node =
      this.index.items.get(nodeId) ?? this.index.duplicateNodes.find((d) => d.meta.id === nodeId);
    if (!node) return [nodeId];
    const m = node.meta as unknown as Record<string, unknown>;
    const aliases = Array.isArray(m.aliases)
      ? m.aliases.filter((a): a is string => typeof a === "string")
      : [];
    return [nodeId, ...aliases];
  }

  /** The item's effective delegation policy for the tier/review gate —
   *  the TE-0797 fold over its resolved Apps, groups and domains. */
  private dispatchItemPolicy(it: IndexedItem): EffectivePolicy {
    return effectivePolicy(
      {
        apps: it.resolved_apps ?? [],
        domains: it.meta.domains,
        cross_cutting: it.cross_cutting !== undefined,
      },
      this.wsr.ws.config,
      (id) => this.dispatchPolicyNames(id),
    );
  }

  /** TE-0799: the tier claim and dispatch treat the item as — the stored
   *  tier, or the effective min_tier when a policy sets a stricter one. */
  private policyTier(tier: Tier | undefined, policy: EffectivePolicy): Tier | undefined {
    const min = policy.min_tier?.value;
    if (min === undefined) return tier;
    if (tier === undefined || tierRank(min) > tierRank(tier)) return min;
    return tier;
  }

  /**
   * TE-0799: what the dispatcher reads off an item — the effective tier
   * (a stored tier below min_tier counts as min_tier), the effective
   * review depth (deep makes the review pick use the deep model) and,
   * TE-0798, the effective autonomy (human_only keeps dispatch off).
   */
  dispatchPolicy(it: IndexedItem): {
    tier?: Tier;
    min_tier?: Tier;
    review_depth?: ReviewDepth;
    autonomy: AutonomyLevel;
  } {
    const p = this.dispatchItemPolicy(it);
    const tier = this.policyTier(it.meta.tier, p);
    return {
      ...(tier !== undefined ? { tier } : {}),
      ...(p.min_tier ? { min_tier: p.min_tier.value } : {}),
      ...(p.review ? { review_depth: p.review.value } : {}),
      autonomy: p.autonomy.value,
    };
  }

  /**
   * The item as the mandate scope match sees it: id, status, title, parent
   * and domains only. `type` stays off so a bare-id or domain clause can
   * name any node (a plan: clause still scopes a plan's tasks through the
   * parent chain), and `dispatch_push` stays off — a pushed item must
   * never bypass a mandate's scope.
   */
  private mandateRunItem(
    it: IndexedItem,
    batchMemberships?: Map<string, RunItemBatchMembership>,
  ): RunItem {
    const meta = it.meta;
    const batch_membership = (batchMemberships ?? this.batchMemberships()).get(meta.id.toUpperCase());
    return {
      id: meta.id,
      status: meta.status,
      title: meta.title,
      parent: meta.parent,
      domains: meta.domains,
      ...this.appSelectorScope(it),
      ...(batch_membership ? { batch_membership } : {}),
    };
  }

  /** Does the mandate's scope selector cover this item? */
  private mandateInScope(m: Mandate, itemId: string): boolean {
    // TE-0819: callers hand the uppercased id — document nodes keep their
    // own case, so the lookup folds like ops.item does
    const it = this.index.getInsensitive(itemId);
    if (!it) return false;
    const batchMemberships = this.batchMemberships();
    const itemsById = new Map<string, RunItem>();
    for (const x of this.index.items.values()) {
      itemsById.set(x.meta.id.toUpperCase(), this.mandateRunItem(x, batchMemberships));
    }
    try {
      return matchesDispatchFilter(
        parseDispatchFilter(m.scope),
        this.mandateRunItem(it, batchMemberships),
        "work",
        itemsById,
      );
    } catch {
      return false;
    }
  }

  /**
   * TEO-0010: the active mandate that owns one item under the seat sweep's
   * overlap rule — the narrower coverage wins, the oldest mandate id breaks
   * a tie. The refusal text names this owner when an amended fixed steward
   * no longer covers an item its live run started with.
   */
  private mandateScopeOwner(itemId: string): Mandate | undefined {
    const key = itemId.toUpperCase();
    const batchMemberships = this.batchMemberships();
    const scopeItems = new Map<string, RunItem>();
    for (const x of this.index.items.values()) {
      scopeItems.set(x.meta.id.toUpperCase(), this.mandateRunItem(x, batchMemberships));
    }
    if (!scopeItems.has(key)) return undefined;
    const covering: Array<{ mandate: Mandate; covered: number }> = [];
    for (const mandate of this.mandates.list()) {
      if (mandate.state !== "active") continue;
      let filter: ReturnType<typeof parseDispatchFilter> | undefined;
      try {
        filter = parseDispatchFilter(mandate.scope);
      } catch {
        filter = undefined;
      }
      let covered = 0;
      let hasItem = false;
      for (const [id, item] of scopeItems) {
        let hit = false;
        try {
          hit = matchesDispatchFilter(filter, item, "work", scopeItems);
        } catch {
          hit = false;
        }
        if (!hit) continue;
        covered += 1;
        if (id === key) hasItem = true;
      }
      if (hasItem) covering.push({ mandate, covered });
    }
    covering.sort((a, b) => a.covered - b.covered || compareIds(a.mandate.id, b.mandate.id));
    return covering[0]?.mandate;
  }

  /**
   * TE-0709: the active mandates whose scope covers at least one item this
   * scope also covers. Two mandates over the same item would each start a
   * seat run on one event, so the propose reply and the confirm preview
   * warn with the other mandate's id. The match is the mandate check's
   * own — the stripped RunItem in 'work' mode; an unparseable stored
   * scope reads as match-all, the way the seat sweep treats it.
   */
  mandateScopeOverlap(scope: string): string[] {
    const batchMemberships = this.batchMemberships();
    const scopeItems = new Map<string, RunItem>();
    for (const x of this.index.items.values()) {
      scopeItems.set(x.meta.id.toUpperCase(), this.mandateRunItem(x, batchMemberships));
    }
    const covers = (
      filter: ReturnType<typeof parseDispatchFilter> | undefined,
      id: string,
    ): boolean => {
      const it = scopeItems.get(id);
      if (!it) return false;
      try {
        return matchesDispatchFilter(filter, it, "work", scopeItems);
      } catch {
        return false;
      }
    };
    const scopeFilter = parseDispatchFilter(scope.trim());
    const ids = [...scopeItems.keys()];
    const overlap: string[] = [];
    for (const m of this.mandates.list()) {
      if (m.state !== "active") continue;
      let filter: ReturnType<typeof parseDispatchFilter> | undefined;
      try {
        filter = parseDispatchFilter(m.scope);
      } catch {
        filter = undefined;
      }
      if (ids.some((id) => covers(scopeFilter, id) && covers(filter, id))) overlap.push(m.id);
    }
    return overlap;
  }

  /** TEO-0018: the open batch a custom steward's dynamic batch scope drives. */
  private batchNightMandateBatch(mandate: Mandate): Batch | undefined {
    if (mandate.fixed !== "custom") return undefined;
    if (!batchNightScopeUsesOpenBatch(mandate.scope)) return undefined;
    return this.batches.open();
  }

  /**
   * TEO-0018: is the item inside the dependency closure of any batch member?
   * depends_on points from a member at the work it needs; the walk is local,
   * cycle-safe and transitive, so a grown dependency-of-a dependency counts.
   */
  private batchNightDependencyOfMember(batch: Batch, itemId: string): boolean {
    const want = itemId.toUpperCase();
    const refsOf = (id: string): string[] => {
      const item = this.index.getInsensitive(id);
      const value = item ? (item.meta as unknown as Record<string, unknown>)[DEPENDS_FIELD] : undefined;
      return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
    };
    const localId = (ref: string): string | undefined => {
      try {
        const parsed = parseItemRef(ref);
        return parsed.workspace ? undefined : parsed.id;
      } catch {
        return undefined;
      }
    };
    const reaches = (start: string): boolean => {
      const seen = new Set<string>();
      const stack = [start];
      while (stack.length) {
        const current = stack.pop()!;
        for (const ref of refsOf(current)) {
          const id = localId(ref);
          if (!id) continue;
          const key = id.toUpperCase();
          if (key === want) return true;
          if (seen.has(key)) continue;
          seen.add(key);
          stack.push(id);
        }
      }
      return false;
    };
    return batch.members.some((member) => member.id.toUpperCase() !== want && reaches(member.id));
  }

  /** TEO-0018: may the night steward approve this grown draft? */
  batchNightGrownDraftApprovable(batch: Batch, member: BatchMember, itemId: string): boolean {
    if (member.kind !== BATCH_KIND_GROWN) return false;
    const item = this.index.getInsensitive(itemId);
    if (!item || item.meta.status !== DRAFT_STATUS) return false;
    if (
      isProblemType(item.meta.type) ||
      (item.meta.domains ?? []).some((domain) => isProblemType(normalizeDomain(domain)))
    ) {
      return true;
    }
    return this.batchNightDependencyOfMember(batch, item.meta.id);
  }

  /**
   * TEO-0018: why the night steward may not approve this grown draft, or null
   * when it may. A #bug always counts; otherwise the draft must be inside a
   * member's dependency closure. Every other grown draft keeps the human seat.
   */
  private batchNightGrownDraftBlock(batch: Batch, member: BatchMember, itemId: string): string | undefined {
    if (member.kind !== BATCH_KIND_GROWN) return undefined;
    const item = this.index.getInsensitive(itemId);
    if (!item || item.meta.status !== DRAFT_STATUS) return undefined;
    if (this.batchNightGrownDraftApprovable(batch, member, itemId)) return undefined;
    return (
      `batch ${batch.id} holds grown draft ${item.meta.id} for the human — ` +
      `only a #bug or a dependency of a member may be approved under the night steward`
    );
  }

  /**
   * The kernel check every human-seat action carrying a mandate id passes
   * first (TE-0593): the mandate must exist, be active, grant the action's
   * power, not escalate it and cover the item — every refusal names the
   * mandate. A budget cap already crossed ends the mandate here and refuses
   * the use, so an expired mandate never runs one more action. Returns the
   * mandate on allow so the caller can record the use.
   */
  async mandateCheck(
    mandateId: string | undefined,
    itemId: string,
    power: MandatePower,
  ): Promise<Mandate | undefined> {
    const raw = mandateId?.trim();
    if (!raw) return undefined;
    const m = this.mandates.require(raw);
    const id = itemId.toUpperCase();
    const inScope = m.state === "active" ? this.mandateInScope(m, id) : false;
    let refusal = mandateRefusal(m, power, inScope, id);
    // TEO-0010: when scope alone refuses the use, name the mandate the
    // overlap rule now gives the item to — a live run that started before
    // the amend must say who took the item over, not only why it lost it
    if (
      refusal &&
      !inScope &&
      m.state === "active" &&
      m.powers.includes(power) &&
      !m.escalate.includes(MANDATE_ESCALATE_ALL) &&
      !m.escalate.includes(power)
    ) {
      const owner = this.mandateScopeOwner(id);
      if (owner) refusal = `${refusal} — owner ${owner.id}`;
    }
    const nightBatch = this.batchNightMandateBatch(m);
    const nightMember = nightBatch?.members.find((member) => member.id.toUpperCase() === id.toUpperCase());
    if (
      nightBatch &&
      !nightMember &&
      !inScope &&
      m.state === "active" &&
      m.powers.includes(power) &&
      !m.escalate.includes(MANDATE_ESCALATE_ALL) &&
      !m.escalate.includes(power)
    ) {
      refusal = `batch ${nightBatch.id} does not hold ${id} — the night steward may act only on batch members`;
    }
    if (refusal) throw new ForbiddenError(refusal);
    if (nightBatch && !nightMember) {
      throw new ForbiddenError(
        `batch ${nightBatch.id} does not hold ${id} — the night steward may act only on batch members`,
      );
    }
    // TE-0798: human_only bars every mandate power on the item — the human's
    // own unmandated actions never reach this check
    const it = this.index.getInsensitive(id);
    if (it) {
      const policy = this.dispatchItemPolicy(it);
      if (policy.autonomy.value === "human_only") {
        await this.policyRefusal(it, `mandate ${m.id} ${power}`, policy, { state: `${m.id}:${power}` });
        throw new ForbiddenError(
          `mandate ${m.id} cannot ${power} ${id} — policy ${this.policySourceText(policy)} sets autonomy human_only`,
        );
      }
    }
    if (nightBatch && nightMember && power === "approve") {
      const grownBlock = this.batchNightGrownDraftBlock(nightBatch, nightMember, id);
      if (grownBlock) throw new ForbiddenError(grownBlock);
    }
    const breach = mandateBudgetBreach(m, this.clock.now());
    if (breach !== null) {
      this.mandates.budgetEnd(m.id, breach);
      await this.store.logEvent({
        ts: this.clock.iso(),
        actor: "human",
        action: "mandate_end",
        note: `${m.id} ended — ${breach}`,
        data: { mandate: m.id, reason: `budget: ${breach}` },
      });
      throw new ForbiddenError(`mandate ${m.id} budget reached — ${breach}`);
    }
    return m;
  }

  /**
   * After a mandated action landed: count the use — `cost` is the use's
   * reported spend, which the max_cost cap reads (a budget breach ends the
   * mandate inside recordUse) — write the 'under M-NNNN' item-log line and,
   * on a budget stop, the event the inbox notice comes from.
   */
  async mandateUsed(
    m: Mandate | undefined,
    itemId: string,
    power: MandatePower,
    cost?: number,
  ): Promise<void> {
    if (!m) return;
    const id = itemId.toUpperCase();
    let ended: string | null = null;
    try {
      ({ ended } = this.mandates.recordUse(m.id, { item: id, action: power, cost }));
    } catch (e) {
      // the mandate ended between check and record — the action already
      // landed under it; the use count is moot on an ended mandate
      if (!(e instanceof ConflictError)) throw e;
    }
    // TE-0819: the log line lands through the stored id — an uppercased
    // guess can name a different node when a task and a document share
    // an id under case folding. TE-0817: a status_line document takes no
    // file annotate — recordUse and the decision event carry the use.
    if (!this.statusLineItem(itemId)) {
      await this.store.annotate(itemId, {
        heading: "Log",
        lines: [`- ${this.clock.iso()} human ${power} under ${m.id}`],
      });
    }
    if (ended !== null) {
      await this.store.logEvent({
        ts: this.clock.iso(),
        actor: "human",
        action: "mandate_end",
        note: `${m.id} ended — ${ended}`,
        data: { mandate: m.id, reason: ended },
      });
    }
  }

  /**
   * TE-0817: a status_line document's file takes no annotate — the
   * mandated use still lands in the mandate record and the decision
   * event; there is no file line to write the 'under M-NNNN' note on.
   */
  private statusLineItem(itemId: string): boolean {
    const it = this.index.getInsensitive(itemId);
    if (!it) return false;
    return (
      typeSpec(this.index.packOf(it) ?? PACK, it.meta.type)?.document?.status_line === true
    );
  }

  /** The 'under M-NNNN' log line without a use count — cascade children of
   *  one mandated action (an epic approve's draft children). */
  async mandateNote(m: Mandate | undefined, itemId: string, power: MandatePower): Promise<void> {
    if (!m) return;
    if (this.statusLineItem(itemId)) return;
    await this.store.annotate(itemId, {
      heading: "Log",
      lines: [`- ${this.clock.iso()} human ${power} under ${m.id}`],
    });
  }

  // ---- mandate lifecycle (the human's levers; agents only propose) ------

  mandatePropose(
    input: {
      request: string;
      scope: string;
      powers: string[];
      budget?: MandateBudget;
      stop?: MandateStop;
      escalate?: string[];
    },
    by: { session: string; machine: string },
  ): Mandate {
    // the scope must parse as a dispatch selector before it is stored —
    // a mandate that cannot say what it covers is refused at propose
    parseDispatchFilter(input.scope.trim());
    return this.mandates.propose(input, by);
  }

  /** Create the fixed steward slots this workspace lacks — daemon start calls it once. */
  ensureFixedStewards(by: { session: string; machine: string }): Mandate[] {
    const before = new Set(this.mandates.list().filter((m) => m.fixed !== undefined).map((m) => m.id));
    const fixed = this.mandates.ensureFixed(by);
    const created = fixed.filter((m) => !before.has(m.id)).map((m) => m.id);
    if (created.length) {
      this.commitMandateFilesSync(created, `te: fixed stewards ${created.join(" ")}`);
    }
    return fixed;
  }

  /**
   * Amend a fixed steward. The empty scope is valid here — it turns the
   * steward off — but a non-empty one must parse before the record writes.
   * TEO-0009: fixed scopes are exclusive. Exact item ids move by adding a
   * negated clause to every other fixed steward that covers the item; an
   * overlap a pattern would create refuses the whole amend before any write.
   */
  mandateAmend(
    id: string,
    input: { scope?: string; powers?: string[] },
    by: { session: string; machine: string },
    opts: { dryRun?: boolean } = {},
  ): MandateAmendOutcome {
    const dryRun = opts.dryRun === true;
    const validated = this.mandates.validateAmend(id, input);
    const projected: Mandate = {
      ...validated.mandate,
      ...(validated.scope !== undefined ? { scope: validated.scope } : {}),
      ...(validated.powers !== undefined ? { powers: validated.powers } : {}),
    };

    if (validated.scope === undefined) {
      if (dryRun) {
        return { mandate: projected, moves: [], refusals: [], changed: [], dry_run: true };
      }
      const m = this.mandates.amend(id, input, by);
      this.commitMandateFilesSync([m.id], `te: amend mandate ${m.id}`);
      return { mandate: m, moves: [], refusals: [], changed: [m], dry_run: false };
    }

    if (validated.scope !== "") parseDispatchFilter(validated.scope);
    const stewards: ExclusiveSteward[] = [];
    for (const m of this.mandates.list()) {
      if (m.fixed !== undefined) stewards.push({ id: m.id, fixed: m.fixed, scope: m.scope });
    }
    const batchMemberships = this.batchMemberships();
    const items = [...this.index.items.values()].map((it) => this.mandateRunItem(it, batchMemberships));
    const plan = planExclusiveStewardAmend({
      target: { id: validated.mandate.id, fixed: validated.mandate.fixed!, scope: validated.mandate.scope },
      stewards,
      scope: validated.scope,
      items,
    });
    if (plan.refusals.length && !dryRun) {
      const text = plan.refusals.map((r) => r.message).join("; ");
      throw new ValidationError(`mandate amend refused — ${text}`, {
        refusals: plan.refusals,
        moves: plan.moves,
      });
    }
    if (dryRun) {
      return {
        mandate: projected,
        moves: plan.moves,
        refusals: plan.refusals,
        changed: [],
        dry_run: true,
      };
    }

    const targetWritten = this.mandates.amend(id, input, by);
    const changed = [targetWritten];
    for (const steward of stewards) {
      if (steward.id === targetWritten.id) continue;
      const nextScope = plan.changedScopes[steward.id];
      if (nextScope === undefined) continue;
      changed.push(this.mandates.amend(steward.id, { scope: nextScope }, by));
    }
    this.commitMandateFilesSync(
      [...new Set(changed.map((m) => m.id))],
      `te: amend mandate ${targetWritten.id}`,
    );
    return {
      mandate: targetWritten,
      moves: plan.moves,
      refusals: [],
      changed,
      dry_run: false,
    };
  }

  mandateConfirm(id: string): Mandate {
    return this.mandates.confirm(id);
  }
  mandatePause(id: string): Mandate {
    return this.mandates.pause(id);
  }
  mandateResume(id: string): Mandate {
    return this.mandates.resume(id);
  }
  mandateEnd(id: string, reason?: string): Mandate {
    return this.mandates.end(id, reason);
  }
  mandateAck(id: string): Mandate {
    return this.mandates.ack(id);
  }

  // ---- batches (TEO-0015 / DISC-26): agents propose, the human seat ------
  // ---- confirms, edits membership and closes -----------------------------

  private _batches?: BatchBook;

  private batchReportItem(it: IndexedItem): BatchReportItem {
    const pack = this.index.packOf(it) ?? PACK;
    const phase = phaseOf(pack, String(it.meta.status));
    return {
      id: it.meta.id,
      title: metaTitleText(it.meta),
      status: String(it.meta.status),
      ...(phase !== undefined ? { phase } : {}),
      terminal: pack.terminal.has(String(it.meta.status)),
      awaiting: flagOf(pack, String(it.meta.status)) === STATUS_FLAGS[1],
      human_question: it.meta.question !== undefined && it.meta.question.to !== "peer",
      dispatch_blocked: it.meta.dispatch_blocked !== undefined,
      evidence: it.sections.find((section) => section.heading.toLowerCase() === "evidence")?.body ?? "",
    };
  }

  private batchCloseReport(batch: Batch): BatchReport {
    return buildBatchReport(batch, (id) => {
      const item = this.index.getInsensitive(id);
      return item === undefined ? undefined : this.batchReportItem(item);
    });
  }

  /** The workspace's batch records — batches/B-NNNN.json in the plans repo. */
  get batches(): BatchBook {
    return (this._batches ??= new BatchBook(
      this.wsr.ws.plansDir,
      this.clock,
      (batch) => this.batchCloseReport(batch),
    ));
  }

  /**
   * TEO-0017: item id (uppercased) → the batch facts the batch: selector
   * targets and search words match. `open_kind` answers only while the
   * holding batch is open — a closed batch's members keep their `batches`
   * entry so batch:B-NNNN still finds them, but batch:/batch:seed/
   * batch:grown stop matching. Read fresh on every call: a grown member
   * joins mid-run and the next sweep must see it.
   */
  batchMemberships(): Map<string, RunItemBatchMembership> {
    return batchMembershipsFromBatches(this.batches.list());
  }

  /** TEO-0018: the fixed steward records, keyed by slot for the night sweep. */
  batchNightFixedStewards(): Partial<Record<"light" | "full" | "custom", Mandate>> {
    const out: Partial<Record<"light" | "full" | "custom", Mandate>> = {};
    for (const mandate of this.mandates.list()) {
      if (mandate.fixed !== undefined && out[mandate.fixed] === undefined) out[mandate.fixed] = mandate;
    }
    return out;
  }

  /**
   * TEO-0018: the member ids one steward scope covers right now, in stored-id
   * spelling. The scope match is the same mandate match every seat action uses,
   * with batch membership injected.
   */
  batchNightCoveredMembers(scope: string, memberIds: readonly string[]): string[] {
    if (!scope.trim() || !memberIds.length) return [];
    let filter: ReturnType<typeof parseDispatchFilter>;
    try {
      filter = parseDispatchFilter(scope);
    } catch {
      return [];
    }
    const batchMemberships = this.batchMemberships();
    const itemsById = new Map<string, RunItem>();
    for (const item of this.index.items.values()) {
      itemsById.set(item.meta.id.toUpperCase(), this.mandateRunItem(item, batchMemberships));
    }
    const covered: string[] = [];
    for (const memberId of memberIds) {
      const item = this.index.getInsensitive(memberId);
      if (!item) continue;
      try {
        if (matchesDispatchFilter(filter, this.mandateRunItem(item, batchMemberships), "work", itemsById)) {
          covered.push(item.meta.id);
        }
      } catch {
        // an unreadable selector branch covers nothing, same as mandateInScope
      }
    }
    return covered;
  }

  /**
   * TEO-0018: write the night-managed fixed-steward values in one validated
   * batch. This deliberately bypasses the human amend planner: the night
   * itself computes the exact member exclusions and later restores the saved
   * scopes byte for byte. Every write still goes through MandateBook.amend,
   * so slot rules and history entries stay intact.
   */
  batchNightWriteMandates(
    changes: Array<{ id: string; scope?: string; powers?: string[] }>,
    by: { session: string; machine: string },
  ): Mandate[] {
    const validated = changes.map((change) => ({
      change,
      check: this.mandates.validateAmend(change.id, { scope: change.scope, powers: change.powers }),
    }));
    for (const entry of validated) {
      if (entry.check.scope !== undefined && entry.check.scope !== "") parseDispatchFilter(entry.check.scope);
    }
    const written: Mandate[] = [];
    for (const { check } of validated) {
      const input: { scope?: string; powers?: string[] } = {};
      if (check.scope !== undefined && check.scope !== check.mandate.scope) input.scope = check.scope;
      if (check.powers !== undefined) {
        const before = new Set(check.mandate.powers);
        const same = check.powers.length === before.size && check.powers.every((power) => before.has(power));
        if (!same) input.powers = check.powers;
      }
      if (input.scope === undefined && input.powers === undefined) continue;
      written.push(this.mandates.amend(check.mandate.id, input, by));
    }
    if (written.length) {
      this.commitMandateFilesSync(
        [...new Set(written.map((mandate) => mandate.id))],
        "te: batch night stewards",
      );
    }
    return written;
  }

  /**
   * Why one seed cannot run tonight, or null when it can: the item must
   * exist, sit on a non-terminal status and carry a type an actor may
   * claim — a plan, a source or a delivery never runs. The answer names
   * the seed so the chat can fix its choice. A batch only points at the
   * item — nothing here writes it.
   */
  private batchSeedProblem(seedId: string): { id: string; problem: string } | null {
    const it = this.index.getInsensitive(seedId);
    if (!it) return { id: seedId, problem: `${seedId} — no item with this id` };
    const pack = this.index.packOf(it) ?? PACK;
    if (pack.terminal.has(String(it.meta.status))) {
      return {
        id: it.meta.id,
        problem: `${it.meta.id} is ${it.meta.status} — a finished item cannot join a batch`,
      };
    }
    const spec = typeSpec(pack, it.meta.type);
    if (spec?.claimable !== true) {
      return {
        id: it.meta.id,
        problem: `${it.meta.id} is type '${it.meta.type}' — a batch member must be work an agent can claim`,
      };
    }
    return null;
  }

  /** The seed ids as stored, or one refusal naming every seed that cannot run. */
  private batchSeedIds(seeds: Array<{ id: string; reason: string }>): Array<{ id: string; reason: string }> {
    const problems: string[] = [];
    const out: Array<{ id: string; reason: string }> = [];
    for (const seed of seeds) {
      if (typeof seed?.id !== "string" || !seed.id.trim()) {
        problems.push("a seed needs an item id");
        continue;
      }
      const problem = this.batchSeedProblem(seed.id);
      if (problem) {
        problems.push(problem.problem);
        continue;
      }
      const it = this.index.getInsensitive(seed.id);
      out.push({ id: it ? it.meta.id : seed.id.trim(), reason: seed.reason });
    }
    if (problems.length) {
      throw new ValidationError(`batch seeds refused — ${problems.join("; ")}`, { seeds: problems });
    }
    return out;
  }

  /**
   * Propose one batch — the chat's chosen seeds with their reasons, the
   * end rules and the growth limits. One live batch per workspace; the
   * record is inert until the human seat confirms it.
   */
  batchPropose(input: BatchProposal, by: { session: string; machine: string }): Batch {
    const seeds = Array.isArray(input?.seeds) ? this.batchSeedIds(input.seeds) : input.seeds;
    const powers = input.powers !== undefined ? mandatePowerList(input.powers) : undefined;
    return this.batches.propose({ ...input, seeds, ...(powers ? { powers } : {}) }, by);
  }

  /** proposed → open. The route layer owns the human-seat gate; `words` is the human's relayed instruction. */
  batchConfirm(id: string, by: { session: string; machine: string }, words?: string): Batch {
    return this.batches.confirm(id, by, words);
  }

  /** The human seat adds one member — the same seed rules as a proposal's. */
  batchAddMember(id: string, input: { id: string; reason: string }, by: { session: string; machine: string }): Batch {
    const problem = this.batchSeedProblem(input.id);
    if (problem) throw new ValidationError(`batch member refused — ${problem.problem}`);
    const it = this.index.getInsensitive(input.id);
    return this.batches.addMember(id, { id: it ? it.meta.id : input.id.trim(), reason: input.reason }, by);
  }

  /** The human seat removes one member — the history entry keeps the reason. */
  batchRemoveMember(id: string, itemId: string, by: { session: string; machine: string }, reason?: string): Batch {
    return this.batches.removeMember(id, itemId, by, reason);
  }

  /** open (or an unwanted proposal) → closed, the reason recorded. */
  batchClose(id: string, reason: string | undefined, by: { session: string; machine: string }): Batch {
    return this.batches.close(id, reason, by);
  }

  /** Acknowledge the closed batch's inbox card; the report is part of the record and stays. */
  batchAck(id: string): Batch {
    return this.batches.ack(id);
  }

  /** The batch actor record for the write that triggered growth. */
  private batchGrowthActor(actor: Session | "human" | "daemon"): { session: string; machine: string } {
    const who = this.actorFor(actor);
    return { session: who.session, machine: who.machine };
  }

  /** A local item a batch-growth ref names; cross-workspace refs never join a batch here. */
  private batchGrowthItem(ref: string): IndexedItem | undefined {
    try {
      const parsed = parseItemRef(ref);
      if (parsed.workspace) return undefined;
      return this.index.getInsensitive(parsed.id);
    } catch {
      return undefined;
    }
  }

  /**
   * TEO-0016: may this item join by growth? It must be claimable work —
   * never a plan, source or delivery — and it must have been created after
   * the batch opened. Items without a created stamp cannot prove that, so
   * they stay out.
   */
  private batchGrowthEligible(item: IndexedItem, batch: Batch): boolean {
    const pack = this.index.packOf(item) ?? PACK;
    if (typeSpec(pack, item.meta.type)?.claimable !== true) return false;
    const openedAt = Date.parse(batch.confirmed_at ?? "");
    const createdAt = Date.parse(item.meta.created ?? "");
    if (Number.isNaN(openedAt) || Number.isNaN(createdAt)) return false;
    return createdAt > openedAt;
  }

  /** Items the human removed from this batch. Growth never puts one back; only the human add lever can. */
  private batchGrowthRemoved(batch: Batch): Set<string> {
    const removed = new Set<string>();
    for (const entry of batch.history) {
      if (entry.action === BATCH_ACTION_REMOVE) removed.add(entry.member.toUpperCase());
    }
    return removed;
  }

  /**
   * The current growth closure candidates. found_by names the member whose
   * work found the item; depends_on runs the other way — the member needs
   * the named item. When several members point at one item the shallowest
   * source wins; a tie prefers the found_by reason, then the earlier seat.
   */
  private batchGrowthCandidates(batch: Batch): Array<{
    item: IndexedItem;
    source: BatchMember;
    reason: string;
    causeRank: number;
    order: number;
  }> {
    type Candidate = {
      item: IndexedItem;
      source: BatchMember;
      reason: string;
      causeRank: number;
      order: number;
    };
    const members = new Map<string, { member: BatchMember; order: number }>();
    batch.members.forEach((member, order) => members.set(member.id.toUpperCase(), { member, order }));
    const held = new Set(batch.held.map((h) => h.id.toUpperCase()));
    const removed = this.batchGrowthRemoved(batch);
    const candidates = new Map<string, Candidate>();
    const consider = (
      item: IndexedItem | undefined,
      source: BatchMember,
      reason: string,
      causeRank: number,
      order: number,
    ) => {
      if (!item || !this.batchGrowthEligible(item, batch)) return;
      const key = item.meta.id.toUpperCase();
      if (members.has(key) || held.has(key) || removed.has(key)) return;
      const existing = candidates.get(key);
      const better =
        !existing ||
        source.depth < existing.source.depth ||
        (source.depth === existing.source.depth &&
          (causeRank < existing.causeRank || (causeRank === existing.causeRank && order < existing.order)));
      if (better) candidates.set(key, { item, source, reason, causeRank, order });
    };

    const refsOf = (item: IndexedItem, field: string): string[] => {
      const value = (item.meta as unknown as Record<string, unknown>)[field];
      return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
    };
    const items = [...this.index.items.values()].sort((a, b) => compareIds(a.meta.id, b.meta.id));
    for (const item of items) {
      if (!this.batchGrowthEligible(item, batch)) continue;
      for (const ref of refsOf(item, FOUND_BY_FIELD)) {
        const sourceItem = this.batchGrowthItem(ref);
        const source = sourceItem ? members.get(sourceItem.meta.id.toUpperCase()) : undefined;
        if (!source) continue;
        consider(item, source.member, `found by ${source.member.id}`, 0, source.order);
      }
    }
    batch.members.forEach((member, order) => {
      const sourceItem = this.index.getInsensitive(member.id);
      if (!sourceItem) return;
      for (const ref of refsOf(sourceItem, DEPENDS_FIELD)) {
        consider(this.batchGrowthItem(ref), member, `needed by ${member.id}`, 1, order);
      }
    });
    return [...candidates.values()].sort(
      (a, b) => a.source.depth - b.source.depth || compareIds(a.item.meta.id, b.item.meta.id) || a.order - b.order,
    );
  }

  /**
   * Put the waits-for-the-human mark on an item the growth limit held.
   * The open question is the mark the inbox and the dispatcher already
   * understand; the batch id is in its text. An existing question is never
   * overwritten — the hold fact joins its context, so the same inbox card
   * names the batch and keeps the question the human already owes.
   */
  private async batchGrowthMarkHeld(itemId: string, batch: Batch, reason: string): Promise<void> {
    const at = this.clock.iso();
    const holdText = `Batch ${batch.id} holds this item: ${reason}.`;
    const question = {
      text: holdText,
      context: "The item stays outside the batch until the human decides.",
      asked_by: "daemon",
      asked_at: at,
    };
    await this.store.annotate(itemId, {
      heading: "Log",
      lines: [`- batch ${batch.id} growth hold: ${reason}`],
      metaPatch: (current) => {
        const existing = current.question as Question | undefined;
        if (!existing || typeof existing.text !== "string") return { question };
        if (existing.text.includes(batch.id) || existing.context?.includes(batch.id)) return {};
        const context = [existing.context?.trimEnd(), holdText].filter(Boolean).join("\n\n");
        return { question: { ...existing, context } };
      },
      actor: this.daemonActor(),
    });
  }

  /**
   * TEO-0016: grow the open batch after a write. Each pass joins every
   * candidate the current members point at, then rescans because a new
   * member can be the source of the next one — the transitive chain. The
   * book refuses a duplicate or a closed batch, so the scan keys members
   * and held items before every write. No open batch means no growth.
   */
  private async batchGrowthSweep(actor: Session | "human" | "daemon"): Promise<void> {
    const by = this.batchGrowthActor(actor);
    for (let round = 0; round < 1000; round++) {
      const batch = this.batches.open();
      if (!batch) return;
      const candidates = this.batchGrowthCandidates(batch);
      if (!candidates.length) return;
      let changed = false;
      for (const candidate of candidates) {
        const live = this.batches.open();
        if (!live || live.id !== batch.id) break;
        const key = candidate.item.meta.id.toUpperCase();
        if (
          live.members.some((m) => m.id.toUpperCase() === key) ||
          live.held.some((h) => h.id.toUpperCase() === key) ||
          this.batchGrowthRemoved(live).has(key)
        ) {
          continue;
        }
        const grown = this.batches.grow(
          live.id,
          { id: candidate.item.meta.id, reason: candidate.reason, source: candidate.source.id },
          by,
        );
        changed = true;
        if (grown.outcome === "held" && grown.holdReason) {
          await this.batchGrowthMarkHeld(candidate.item.meta.id, grown.batch, grown.holdReason);
        }
      }
      if (!changed) return;
    }
  }

  /**
   * TE-0594: the steward's recorded decisions — the newest
   * `steward_decision` events, newest first. The event log is the record:
   * a decision is a fact that happened, not state to keep elsewhere.
   * TE-0778: this is the desk's log now (GET /api/steward/decisions); the
   * inbox keeps only stewardEscalations — what still asks the human.
   */
  async stewardDecisions(limit = 20): Promise<StewardDecisionRow[]> {
    const { readAllEventsCached } = await import("../../core/events/log.js");
    const { events } = await readAllEventsCached(join(this.wsr.ws.plansDir, "events"));
    return events
      .filter((e) => e.action === "steward_decision")
      .sort((a, b) => (a.ts < b.ts ? 1 : -1))
      .slice(0, limit)
      .map(stewardDecisionRow);
  }

  /**
   * TE-0778: the steward escalations still waiting on the human. An
   * 'escalate' decision asks the human to act on its item, so it stays
   * listed while the item sits in `waiting` — the ids the inbox's
   * human sections hold — and no newer escalate on the same item
   * replaced it. Once the human acts the item leaves the waiting set
   * and the row clears itself; nothing is marked or stored.
   */
  async stewardEscalations(
    waiting: ReadonlySet<string>,
    limit = 50,
  ): Promise<StewardDecisionRow[]> {
    const { readAllEventsCached } = await import("../../core/events/log.js");
    const { events } = await readAllEventsCached(join(this.wsr.ws.plansDir, "events"));
    const seen = new Set<string>();
    const out: StewardDecisionRow[] = [];
    for (const e of events
      .filter(
        (e) =>
          e.action === "steward_decision" &&
          e.item !== undefined &&
          waiting.has(e.item.toUpperCase()) &&
          (e.data as Record<string, unknown> | undefined)?.decision === "escalate",
      )
      .sort((a, b) => (a.ts < b.ts ? 1 : -1))) {
      const key = e.item!.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(stewardDecisionRow(e));
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * TE-0679: record a steward advice/escalate decision — the item log line
   * and the steward_decision event the inbox reads. The same
   * recommendation on the same item is written once: a repeat answers
   * { recorded: false } and adds nothing.
   */
  async stewardAdvice(decision: {
    item: string;
    mandate: string;
    run: string;
    event: string;
    kind: "advice" | "escalate";
    recommendation: string;
    model?: string | null;
  }): Promise<{ recorded: boolean }> {
    const item = decision.item.trim().toUpperCase();
    // TE-0819: the annotate write needs the stored id — the uppercase form
    // is only for the dedup and event fields, which always carry it
    const stored = decision.item.trim();
    const recommendation = decision.recommendation.trim();
    const recent = await this.stewardDecisions(200);
    const last = recent.find(
      (d) =>
        d.item === item &&
        (d.decision === "advice" || d.decision === "escalate") &&
        d.recommendation !== undefined,
    );
    if (last?.recommendation === recommendation) return { recorded: false };
    await this.store.annotate(stored, {
      heading: "Log",
      lines: [
        `- ${this.clock.iso()} steward ${decision.kind} under ${decision.mandate}: ${recommendation}`,
      ],
    });
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "steward",
      session: decision.run,
      item,
      action: "steward_decision",
      note: `${decision.mandate} ${decision.kind} on ${item} (event ${decision.event})`,
      data: {
        mandate: decision.mandate,
        item,
        event: decision.event,
        decision: decision.kind,
        model: decision.model ?? null,
        recommendation,
        run: decision.run,
      },
    });
    return { recorded: true };
  }

  /**
   * The pack a node's record streams resolve on (TE-0452): the indexed
   * node's own pack — a node of a second pack carries the streams its
   * pack declares. An id the index does not carry (a #domain, a D-NNNN)
   * answers undefined — the record codec falls back to the bound pack.
   */
  private recordPackOf(id: string): Pack | undefined {
    const it = this.index.get(id);
    return it === undefined ? undefined : this.index.packOf(it);
  }

  /**
   * The workspace's lessons_stale_after as ms (TE-0406) — undefined when
   * the value does not parse or is not positive; the stale check is off
   * then (brief keeps every lesson, findings reports none).
   */
  private lessonsStaleAfterMs(): number | undefined {
    try {
      const ms = parseDuration(this.wsr.ws.config.lessons_stale_after);
      return ms > 0 ? ms : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The workspace's lesson_unused_after as ms (TE-0429) — the config key
   * rides the .passthrough() schema: 0 (or a 0-length duration) disables
   * the unused_lesson finding, an absent key defaults to 60d.
   */
  private lessonUnusedAfterMs(): number {
    const raw = (this.wsr.ws.config as Record<string, unknown>).lesson_unused_after;
    if (raw === 0 || raw === "0") return 0;
    try {
      const ms = parseDuration(String(raw ?? "60d"));
      return ms > 0 ? ms : 0;
    } catch {
      return 60 * 86_400_000;
    }
  }

  /**
   * The workspace's memory_review_after as ms (TE-0587 / MM5) — 0 when
   * the check is off; the (unconfirmed) mark and the memory_review
   * finding both read it.
   */
  private memoryReviewAfterMs(): number {
    return memoryReviewAfterMsOf(this.wsr.ws.config.memory_review_after);
  }

  /** The machine-local lesson-shown counters (TE-0429). */
  private lessonShownStore(): LessonShownStore {
    return new LessonShownStore({
      workspace: this.wsr.ws.name,
      home: this.home,
      clock: this.clock,
    });
  }

  /**
   * Count the lessons a brief reply showed to a session (TE-0429):
   * `entries` is the brief's ranked context_lessons, `replyText` what the
   * session received — only the lines that printed count, and a session
   * counts each lesson once. A bad write must never break a brief.
   */
  noteLessonsShown(
    entries: { ref: string; line: string }[] | undefined,
    replyText: string,
    session: string | undefined,
    item: string,
  ): void {
    if (!session || !entries?.length) return;
    try {
      const store = this.lessonShownStore();
      for (const ref of lessonRefsShown(entries, replyText)) {
        store.record(lessonShownKey(ref), session, item);
      }
    } catch {
      /* a counter write never breaks a brief */
    }
  }

  /**
   * Every live lesson's `#domain:n` ref with its confirm date and text —
   * the same rows the stale_lesson and unused_lesson findings and the
   * te metrics lessons table read (TE-0429).
   */
  private async liveLessons(): Promise<
    { ref: string; at: number; text: string; path: string; kind: string }[]
  > {
    const lessons: { ref: string; at: number; text: string; path: string; kind: string }[] = [];
    for (const f of await readdir(join(this.wsr.ws.plansDir, "lessons")).catch(() => [] as string[])) {
      if (!f.endsWith(".md")) continue;
      const domain = f.slice(0, -3);
      for (const { n, rec } of await liveLessonEntries(this.wsr.ws.plansDir, domain)) {
        const at = Date.parse(rec.at);
        if (!Number.isFinite(at)) continue;
        lessons.push({
          ref: `#${domain}:${n}`,
          at,
          text: lessonBodyRest(liveBody(rec)).slice(0, 120),
          path: join("lessons", f),
          kind: String(rec.fields.kind ?? "lesson"),
        });
      }
    }
    return lessons;
  }

  /**
   * The approved preferences and facts one plans dir delivers to this
   * identity — the read MM2 made local, shared with MM4's linked
   * workspaces. `config` is the workspace's own, so a linked memory's
   * audience resolves against its home workspace's agent tables.
   */
  private async memoriesInPlansDir(
    plansDir: string,
    config: MemoryMatchConfig & { memory_review_after?: unknown },
    identity: MemoryIdentity,
  ): Promise<SessionMemory[]> {
    const out: SessionMemory[] = [];
    // TE-0587 / MM5: review_by = the record's confirm date + this
    // workspace's memory_review_after — past it the memory still delivers,
    // marked (unconfirmed), until the human confirms or drops it
    const reviewMs = memoryReviewAfterMsOf(config.memory_review_after);
    const now = this.clock.now();
    for (const f of await readdir(join(plansDir, "lessons")).catch(() => [] as string[])) {
      if (!f.endsWith(".md")) continue;
      const domain = normalizeDomain(f.slice(0, -3));
      for (const { rec } of await liveLessonEntries(plansDir, domain)) {
        const kind = String(rec.fields.kind ?? "lesson");
        if (kind !== "preference" && kind !== "fact") continue;
        // TE-0605 / RL1: the record's whole selector — roles, models and
        // kinds are its session axes; an item axis a session cannot
        // answer keeps the memory undelivered here
        const scope = rec.fields.scope as LessonScope | undefined;
        if (!scopeMatches(scope, scopeTargetOfIdentity(identity, config))) continue;
        const at = Date.parse(rec.at);
        const unconfirmed = reviewMs > 0 && Number.isFinite(at) && now - at > reviewMs;
        out.push({
          id: rec.id,
          kind,
          text: lessonTextOf(liveBody(rec)),
          at: rec.at,
          domain,
          ...(unconfirmed ? { unconfirmed: true } : {}),
        });
      }
    }
    return out;
  }

  /**
   * TE-0586 / MM4: the `memory_from:` links that resolve — each named
   * workspace's plans dir and config, read-only. A name missing from
   * `links:` or a path that does not resolve is skipped here; hello
   * reports it once through memoryFromWarnings. Memories are never
   * written back to a linked workspace.
   */
  private memoryFromLinks(): { name: string; plansDir: string; config: WorkspaceConfig }[] {
    const cfg = this.wsr.ws.config;
    const out: { name: string; plansDir: string; config: WorkspaceConfig }[] = [];
    for (const name of cfg.memory_from) {
      const root = cfg.links[name];
      if (root === undefined) continue;
      try {
        const linked = resolveWorkspace(root, { home: this.home });
        out.push({ name, plansDir: linked.plansDir, config: linked.config });
      } catch {
        /* missing link path — warned at hello, skipped */
      }
    }
    return out;
  }

  /**
   * TE-0586 / MM4: one warning line per `memory_from:` entry that cannot
   * be read — a name with no `links:` path, or a path that does not
   * resolve to a workspace. Hello prints these once; the entry is
   * skipped, never an error.
   */
  memoryFromWarnings(): string[] {
    const cfg = this.wsr.ws.config;
    const out: string[] = [];
    for (const name of cfg.memory_from) {
      const root = cfg.links[name];
      if (root === undefined) {
        out.push(`warning: memory_from '${name}' has no links: entry — skipped`);
        continue;
      }
      try {
        resolveWorkspace(root, { home: this.home });
      } catch {
        out.push(`warning: memory_from '${name}' — '${root}' is not a workspace — skipped`);
      }
    }
    return out;
  }

  /**
   * TE-0584 / MM2 + TE-0586 / MM4: the approved preferences and facts
   * whose audience reaches this identity — the team memory hello/start
   * deliver in the `memory:` block and GET /agent/memory lists in full,
   * plus the `memory_from:` linked workspaces' memories marked with
   * their source name. Live lesson records only: a pending memory stays
   * invisible until the human approves it, and kind `lesson` records
   * stay in the brief as before. A local memory with the same text wins
   * over a linked one.
   */
  async sessionMemories(identity: MemoryIdentity = {}): Promise<SessionMemory[]> {
    const out = await this.memoriesInPlansDir(
      this.wsr.ws.plansDir,
      this.wsr.ws.config,
      identity,
    );
    const seen = new Set(out.map((m) => m.text.replace(/\s+/g, " ").trim()));
    for (const link of this.memoryFromLinks()) {
      for (const m of await this.memoriesInPlansDir(link.plansDir, link.config, identity)) {
        const key = m.text.replace(/\s+/g, " ").trim();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ ...m, source: link.name });
      }
    }
    return out;
  }

  /**
   * The `memory:` block lines for a session — [] when no approved memory's
   * audience reaches it, so a workspace with no memories replies byte-equal
   * to before (TE-0584).
   */
  async memoryBlock(session?: Session | null): Promise<string[]> {
    return memoryBlockLines(
      await this.sessionMemories(memoryIdentityOf(session ?? undefined)),
    );
  }

  /* --- rules in the brief (TE-0606 / RL2) --------------------------------- */

  /** One stored rule record as a served-rule row — the async and sync readers share it (RL4). */
  private ruleRow(e: {
    domain: string;
    n: number;
    rec: KernelRecord;
  }): ServedRule & { scope: LessonScope } {
    const id = `#${e.domain}:${e.n}`;
    const version = lessonRecordVersion(e.rec);
    const scope = (e.rec.fields.scope as LessonScope | undefined) ?? {};
    const check = e.rec.fields.check;
    return {
      id,
      version,
      hashKey: `${id}@${version}`,
      text: lessonTextOf(liveBody(e.rec)),
      at: e.rec.at,
      axes: LESSON_SCOPE_AXES.filter((a) => scope[a]?.length).length,
      scope,
      ...(e.rec.fields.see !== undefined ? { see: String(e.rec.fields.see) } : {}),
      ...(typeof check === "string" && check ? { check } : {}),
      ...(e.rec.fields.quiet === true ? { quiet: true } : {}),
    };
  }

  /** One live rule with its parsed scope — the selection's working row. */
  private async ruleRows(): Promise<(ServedRule & { scope: LessonScope })[]> {
    const out: (ServedRule & { scope: LessonScope })[] = [];
    for (const e of await ruleEntries(this.wsr.ws.plansDir)) {
      out.push(this.ruleRow(e));
    }
    return out;
  }

  /** The sync twin of ruleRows (TE-0608 / RL4) — the verify badge path cannot await. */
  private ruleRowsSync(): (ServedRule & { scope: LessonScope })[] {
    return ruleEntriesSync(this.wsr.ws.plansDir).map((e) => this.ruleRow(e));
  }

  /**
   * The item-side axes of a rule scope target — the Touches give the
   * repos/paths axes, resolved touches the apps, targets the machines and
   * domains the domains (the same item axes the scoped lessons read).
   * Shared by the async and sync paths.
   */
  private ruleScopeTargetBase(it: IndexedItem, touches: Touch[]): ScopeTarget {
    return {
      repos: [...new Set(touches.map((t) => t.repo).filter(Boolean))],
      paths: touches,
      domains: it.meta.domains ?? [],
      // TE-0612 / RL6: each resolved app id plus its declared aliases —
      // a selector may name the App either way
      apps: scopeAppNames(
        this.wsr.ws.root,
        (it.resolved?.touches ?? []).flatMap((r) => r.nodes),
      ),
      machines: (it.meta.targets ?? [])
        .map((t) => {
          try {
            return this.wsr.ws.config.targets[parseTargetRef(t).resource]?.machine;
          } catch {
            return undefined;
          }
        })
        .filter((x): x is string => Boolean(x))
        .map(kebab),
    };
  }

  /**
   * The scope target a rule selection answers (RL2): the item's axes
   * plus the session's identity — role, model and agent kind through
   * RL1's scopeTargetOfIdentity.
   */
  private async ruleScopeTarget(
    it: IndexedItem,
    session?: Session | null,
  ): Promise<ScopeTarget> {
    const touches = await this.touchesOf(it);
    const sessionAxes = scopeTargetOfIdentity(
      memoryIdentityOf(session ?? undefined),
      this.wsr.ws.config,
    );
    return { ...this.ruleScopeTargetBase(it, touches), ...sessionAxes };
  }

  /**
   * The item-side scope target for a rule's check (TE-0608 / RL4): no
   * session axes — a rule check enforces on the item, so a selector that
   * declares a role/model/kind axis never matches here.
   */
  private ruleScopeTargetSync(it: IndexedItem): ScopeTarget {
    return this.ruleScopeTargetBase(it, this.touchesOfSync(it));
  }

  /**
   * The live rules whose scope matches this item and session (RL2):
   * narrower scope first (more declared axes), then newest. Every match
   * comes back — the brief block caps the print, GET /agent/rules?item=
   * lists them all.
   */
  async rulesForItem(
    it: IndexedItem,
    session?: Session | null,
  ): Promise<ServedRule[]> {
    const target = await this.ruleScopeTarget(it, session);
    return (await this.ruleRows())
      .filter((r) => scopeMatches(r.scope, target))
      .sort(
        (a, b) =>
          b.axes - a.axes ||
          Date.parse(b.at) - Date.parse(a.at) ||
          a.id.localeCompare(b.id),
      )
      .map(({ scope: _scope, ...r }) => r);
  }

  /** Every live rule, unfiltered — the review brief's changed marks read this. */
  async liveRules(): Promise<ServedRule[]> {
    return (await this.ruleRows()).map(({ scope: _scope, ...r }) => r);
  }

  /**
   * The rule a `#domain:n` ref names — undefined when it is gone.
   * TE-0607 / RL3: a retired rule still resolves — `retired` carries its
   * reason so GET /agent/rule/<id> can print the mark.
   */
  async ruleByRef(
    ref: string,
  ): Promise<(ServedRule & { scope: LessonScope; retired?: string }) | undefined> {
    const parts = parseRuleRef(ref);
    if (!parts) return undefined;
    const domain = normalizeDomain(parts.domain);
    for (const { n, rec } of await lessonEntries(this.wsr.ws.plansDir, domain)) {
      if (n !== parts.n || rec.fields.kind !== RULE_KIND) continue;
      const id = `#${domain}:${n}`;
      const version = lessonRecordVersion(rec);
      const scope = (rec.fields.scope as LessonScope | undefined) ?? {};
      const retired = rec.fields.retired;
      return {
        id,
        version,
        hashKey: `${id}@${version}`,
        text: lessonTextOf(liveBody(rec)),
        at: rec.at,
        axes: LESSON_SCOPE_AXES.filter((a) => scope[a]?.length).length,
        scope,
        ...(rec.fields.see !== undefined ? { see: String(rec.fields.see) } : {}),
        ...(retired !== undefined ? { retired: String(retired) } : {}),
      };
    }
    return undefined;
  }

  /**
   * GET /agent/rule/<id> (RL2): the rule's text plus its see: detail
   * file — a plans-repo path or `repo:path` — capped at 120 lines.
   */
  async ruleDetail(ref: string): Promise<
    | { rule: ServedRule & { retired?: string }; see?: { path: string; lines: string[]; total: number } }
    | undefined
  > {
    const rule = await this.ruleByRef(ref);
    if (!rule) return undefined;
    const see = rule.see;
    if (!see) return { rule };
    const { repo, path } = see.includes(":")
      ? { repo: see.slice(0, see.indexOf(":")), path: see.slice(see.indexOf(":") + 1) }
      : { repo: undefined, path: see };
    const base = repo ? this.repoDir(repo) : this.wsr.ws.plansDir;
    if (!base) return { rule };
    // TE-0611: confine the see: file to the selected root — a lexical
    // resolve refuses `..` escapes and absolute paths, and a realpath
    // compare refuses a symlink inside the root that points outside it.
    // A refused path is withheld like a missing file.
    const root = resolve(base);
    const file = resolve(root, path);
    let confined = file !== root && file.startsWith(root + sep);
    if (confined) {
      try {
        const realRoot = realpathSync(root);
        const realFile = realpathSync(file);
        confined = realFile !== realRoot && realFile.startsWith(realRoot + sep);
      } catch {
        confined = false;
      }
    }
    if (!confined) return { rule };
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) return { rule };
    const all = text.replace(/\r\n/g, "\n").split("\n");
    while (all.length && !all[all.length - 1].trim()) all.pop();
    return {
      rule,
      see: {
        path: see,
        lines: all.slice(0, 120),
        total: all.length,
      },
    };
  }

  async brief(id: string) {
    const it = this.item(id);
    const itemId = it.meta.id;
    const source = await this.source(it);
    const sectionBody = (dep: IndexedItem, name: string) =>
      dep.sections.find((s) => s.heading.toLowerCase() === name.toLowerCase())?.body ?? "";
    // archiving/starring is bookkeeping, not an outcome — skip those lines;
    // the record trailer renders as "(by s@m, of ref)" (TE-0387 / K4)
    const lastLine = (s: string, streamId: string, pack?: Pack) =>
      recordView(
        streamId,
        s
          .trim()
          .split("\n")
          .filter((l) => l && !/ (un)?(archived|starred)( \w+)? \(status /.test(l))
          .at(-1) ?? "",
        undefined,
        pack,
      );
    const deps = it.meta.depends_on.map((ref) => {
      const parsed = parseItemRef(ref);
      const dep = parsed.workspace ? undefined : this.index.get(parsed.id);
      return {
        ref,
        status: dep?.meta.status ?? this.links?.statusOf(ref) ?? "unknown",
        archived: Boolean(dep?.meta.archived),
        /** satisfied only because review_unblocks: its work may still be rejected */
        pending:
          dep?.meta.status === REVIEW_STATUS &&
          depSatisfied(REVIEW_STATUS, this.wsr.ws.config.review_unblocks, dep.meta.unblocks_on),
        /** a key task: dependents wait for its acceptance */
        key:
          (dep?.meta.unblocks_on ?? (this.wsr.ws.config.review_unblocks ? UNBLOCK_EARLY : UNBLOCK_DONE)) ===
          UNBLOCK_DONE,
        outcome: dep ? lastLine(sectionBody(dep, "Log"), "log", this.index.packOf(dep)) : "",
        evidence: dep ? lastLine(sectionBody(dep, "Evidence"), "evidence", this.index.packOf(dep)) : "",
        /** provides: lines from all of the dep's ## Evidence (GL-0325) */
        provides: dep
          ? sectionBody(dep, "Evidence")
              .split("\n")
              .map((l) => /^- provides:\s*(.+)$/.exec(stripTrailer(l).trim())?.[1])
              .filter((x): x is string => Boolean(x))
          : [],
      };
    });
    // TE-0405: the item's relation signals — what the ranked context blocks
    // place each candidate against (deps, the parent chain, Touches, domains)
    const myTouches = await this.touchesOf(it);
    const idOfRef = (ref: string | undefined): string | undefined => {
      if (!ref) return undefined;
      try {
        return parseItemRef(ref).id;
      } catch {
        return undefined;
      }
    };
    const parentIdOf = (x: IndexedItem): string | undefined => idOfRef(x.meta.parent);
    const dep_ids = new Set(
      it.meta.depends_on.map((r) => idOfRef(r)).filter((x): x is string => Boolean(x)),
    );
    const parent_id = parentIdOf(it);
    const ancestors: string[] = [];
    for (let cur = parent_id; cur !== undefined && !ancestors.includes(cur); ) {
      ancestors.push(cur);
      const p = this.index.get(cur);
      cur = p ? parentIdOf(p) : undefined;
    }
    const ctx_item = {
      id: it.meta.id,
      title: metaTitleText(it.meta),
      domains: it.meta.domains,
      touches: myTouches,
      depends_on: [...dep_ids],
      parent: parent_id,
      ancestors,
      // TE-0783: the item's resolved Apps — a leaf's own Touches Apps, a
      // container's derived set (TE-0763); empty without the apps pack
      apps: it.resolved_apps ?? [],
      // TE-0784: the Apps those Apps `use` — knowledge_uses_hops deep
      // (default 1, 0 off); empty without the apps pack
      used_apps: this.usedAppsOf(
        it.resolved_apps ?? [],
        this.wsr.ws.config.knowledge_uses_hops,
      ),
    };
    // every item's Touches once — the overlap checks and the context
    // ranking share the map instead of re-reading each file per use
    const touchById = new Map<string, Touch[]>([[it.meta.id, myTouches]]);
    for (const d of this.index.items.values()) {
      if (!touchById.has(d.meta.id)) touchById.set(d.meta.id, await this.touchesOf(d));
    }
    // decisions of the item, its parent chain and its dependencies apply
    // directly — the ranked rest lands in context_decisions (TE-0405)
    const decision_ids = new Set([itemId, ...dep_ids, ...ancestors]);
    // TE-0406: live decisions the record data marks as opposing — each
    // brief decision line that names one carries the conflict mark
    const conflicts = conflictingDecisionIds(this.index);
    const decisions = [...this.index.decisions.values()]
      .filter((d) => {
        try {
          return decision_ids.has(parseItemRef(d.meta.item).id);
        } catch {
          return false;
        }
      })
      // brief shows the live value: a corrected decision renders its
      // corrected title (TE-0388) — the stored meta stays untouched
      .map((d) => {
        const owner = idOfRef(d.meta.item);
        return {
          ...d,
          meta: { ...d.meta, title: liveDecisionTitle(d) },
          provenance: decisionProvenance(d),
          relation:
            owner === id ? ("this item" as const) : dep_ids.has(owner!) ? ("dependency" as const) : ("same plan" as const),
          conflicts: conflicts.get(d.meta.id),
        };
      })
      .sort(
        (a, b) =>
          RELATION_ORDER[a.relation] - RELATION_ORDER[b.relation] || a.meta.id.localeCompare(b.meta.id),
      );
    const targets = it.meta.targets.map((t) => {
      const parsed = parseTargetRef(t);
      const res = this.wsr.ws.resources.get(parsed.resource);
      return {
        ref: t,
        resource: parsed.resource,
        kind: res?.config.kind ?? "unknown",
        path: it.claim?.paths?.[parsed.resource] ?? res?.path,
        host: res?.config.kind === "ssh" ? res.config.host : undefined,
      };
    });
    // reverse edges: the items this one unblocks (it.blocks is derived by the index)
    const dependents = it.blocks.map((ref) => {
      const dep = this.index.get(ref);
      return { ref, status: dep?.meta.status ?? "unknown", archived: Boolean(dep?.meta.archived) };
    });
    // TE-0179: inherited text (the parent plan's context, a relates
    // source's digest) stops at brief_inherit_lines with a `more` hint
    const inheritCap = this.wsr.ws.config.brief_inherit_lines;
    const capInherited = (text: string, more: string) => {
      const ls = text.trim().split("\n");
      if (ls.length === 1 && !ls[0]) return "";
      return ls.length <= inheritCap
        ? ls.join("\n")
        : `${ls.slice(0, inheritCap).join("\n")}\n… (${ls.length - inheritCap} more lines — ${more})`;
    };
    // loose references, both ways — e.g. a plan pointing back at the idea(s)
    // it was generated from. Reference only: no ordering, no blocking.
    const relates = it.meta.relates.map((ref) => {
      const parsed = parseItemRef(ref);
      const dep = parsed.workspace ? undefined : this.index.get(parsed.id);
      // a relates source gives its distilled text — summary, key points and
      // the decisions it reached — not only id + status
      const digest =
        dep && isSourceType(dep.meta.type)
          ? capInherited(
              ["Summary", "Key points", "Decisions reached"]
                .map((h) => sectionBody(dep, h).trim())
                .filter(Boolean)
                .join("\n\n"),
              `brief ${parsed.id}`,
            )
          : "";
      return {
        ref,
        status: dep?.meta.status ?? this.links?.statusOf(ref) ?? "unknown",
        ...(digest ? { digest } : {}),
      };
    });
    const found_by = (it.meta.found_by ?? []).map((ref) => {
      const parsed = parseItemRef(ref);
      const dep = parsed.workspace ? undefined : this.index.get(parsed.id);
      return { ref, status: dep?.meta.status ?? this.links?.statusOf(ref) ?? "unknown" };
    });
    // GL-0356: context from past work — the parent plan's goal line,
    // titles of decisions in this item's domains, and the newest done
    // items that touched the same paths.
    let plan_goal: string | undefined;
    let plan:
      | {
          id: string;
          title: string;
          summary: string;
          architecture: string;
          decisions: { id: string; title: string }[];
        }
      | undefined;
    if (it.meta.parent) {
      try {
        const p = this.index.get(parseItemRef(it.meta.parent).id);
        if (p) {
          plan_goal =
            sectionBody(p, "Summary").trim().split("\n").find((l) => l.trim()) ?? p.meta.title;
          // TE-0179: the full plan context — the whole Summary, an
          // Architecture section if present, and the plan's own decisions
          plan = {
            id: p.meta.id,
            title: p.meta.title,
            summary: capInherited(sectionBody(p, "Summary"), `brief ${p.meta.id}`),
            architecture: capInherited(sectionBody(p, "Architecture"), `brief ${p.meta.id}`),
            decisions: [...this.index.decisions.values()]
              .filter((d) => {
                try {
                  return parseItemRef(d.meta.item).id === p.meta.id;
                } catch {
                  return false;
                }
              })
              .map((d) => ({ id: d.meta.id, title: liveDecisionTitle(d) })),
          };
        }
      } catch {
        /* bad parent ref — the validator reports it */
      }
    }
    // TE-0179: a reviewer reads the submission record from brief — the
    // item's own Evidence, For the human and Walkthrough, and the latest
    // Review entry — instead of opening the item file on disk
    const reviewBody = sectionBody(it, "Review").trim();
    const reviewLines = reviewBody.split("\n");
    let lastReview = -1;
    for (const [i, l] of reviewLines.entries()) if (l.startsWith("- ")) lastReview = i;
    // evidence and the review verdict are record streams — the view shows
    // who wrote each line and on what basis (TE-0387 / K4)
    const submission =
      it.meta.status === REVIEW_STATUS || (it.meta.attempts ?? 0) > 0
        ? {
            evidence: recordView("evidence", sectionBody(it, "Evidence").trim(), itemId, this.index.packOf(it)),
            for_human: sectionBody(it, "For the human").trim(),
            walkthrough: sectionBody(it, "Walkthrough").trim(),
            latest_review:
              lastReview < 0
                ? ""
                : recordView(
                    REVIEW_RECORD,
                    reviewLines.slice(lastReview).join("\n"),
                    itemId,
                    this.index.packOf(it),
                  ),
          }
        : undefined;
    const listed = new Set(decisions.map((d) => d.meta.id));
    // TE-0176: a pick made on a review card is context for its item only —
    // it must not leak into other briefs as a domain rule
    const reviewCardPicks = this.reviewCardDecisionIds();
    const domainMatches = (d: DecisionDoc) => {
      if (listed.has(d.meta.id) || reviewCardPicks.has(d.meta.id)) return false;
      try {
        const src = this.index.get(parseItemRef(d.meta.item).id);
        return src !== undefined && src.meta.domains.some((x) => it.meta.domains.includes(x));
      } catch {
        return false;
      }
    };
    const histAll: HistoryRow[] = [];
    // TE-0197: open bugs on the same paths — a coder must see them before it
    // repeats a known failure or undoes a fix.
    const open_bugs: { id: string; title: string; status: string }[] = [];
    for (const d of this.index.items.values()) {
      if (d.meta.id === it.meta.id) continue;
      const overlapping = touchesOverlap(myTouches, touchById.get(d.meta.id) ?? []).length > 0;
      if (!overlapping) continue;
      if (d.meta.status === DONE_STATUS) {
        histAll.push(historyRow(d));
        continue;
      }
      if (
        d.meta.status !== DROPPED_STATUS &&
        !d.meta.archived &&
        isProblemItem(d.meta)
      ) {
        open_bugs.push({ id: d.meta.id, title: d.meta.title, status: d.meta.status });
      }
    }
    histAll.sort((a, b) => b.date.localeCompare(a.date) || compareIds(b.id, a.id));
    open_bugs.sort((a, b) => compareIds(b.id, a.id));
    // TE-0405: the ranked context — decisions of other items that apply
    // (a dep-less link stronger than the bare domain), the lessons that
    // rank for the item's domains and paths, and the most similar done
    // items. Each entry carries its reason — the brief line shows it.
    // TE-0783: the 'same app' signal — collect every stored App name the
    // decision candidates carry so one K-b pass resolves them all to
    // node ids (dormant without the apps pack)
    const decision_app_names = new Set<string>();
    for (const d of this.index.decisions.values()) {
      if (listed.has(d.meta.id) || reviewCardPicks.has(d.meta.id)) continue;
      if (idOfRef(d.meta.item) === undefined) continue;
      for (const v of decisionAppNames(d)) decision_app_names.add(v);
    }
    const decision_app_ids = this.appIdsForNames([...decision_app_names]);
    const decision_candidates: (ContextCandidate & {
      title_live: string;
      question: string;
      provenance: string;
    })[] = [];
    for (const d of this.index.decisions.values()) {
      if (listed.has(d.meta.id) || reviewCardPicks.has(d.meta.id)) continue;
      const owner_id = idOfRef(d.meta.item);
      if (owner_id === undefined) continue;
      const owner = this.index.get(owner_id);
      decision_candidates.push({
        id: d.meta.id,
        item: owner_id,
        title: owner ? metaTitleText(owner.meta) : liveDecisionTitle(d),
        domains: owner?.meta.domains ?? [],
        touches: touchById.get(owner_id) ?? [],
        parent: owner ? parentIdOf(owner) : undefined,
        // the owning item's resolved Apps plus the record's own `apps:`
        // strings resolved to node ids (TE-0768)
        apps: [
          ...new Set([
            ...(owner?.resolved_apps ?? []),
            ...decisionAppNames(d).flatMap(
              (v) => decision_app_ids.get(v.trim().toLowerCase()) ?? [],
            ),
          ]),
        ],
        date: d.meta.created ?? "",
        title_live: liveDecisionTitle(d),
        question: decisionQuestion(d),
        provenance: decisionProvenance(d),
      });
    }
    // TE-0788: the knowledge budget replaced the flat five-line 'used
    // app' cap — every ranked candidate reaches the brief data with its
    // rank tier and date, and the renderer fills one character budget
    // across the kinds by rank
    // a decision whose only link is the domain stays out — it waits
    // behind more=domain_decisions
    const context_decisions = rankContext(ctx_item, decision_candidates)
      .filter((r) => r.tier < CONTEXT_TIER["same domain"])
      .map((r) => ({
        id: r.candidate.id,
        title: r.candidate.title_live,
        item: r.candidate.item!,
        question: r.candidate.question,
        provenance: r.candidate.provenance,
        reason: contextReasonText(r),
        conflicts: conflicts.get(r.candidate.id),
        tier: r.tier,
        date: r.candidate.date ?? "",
      }));
    // the folded domain list holds only what the ranked block did not
    // already show — a decision printed once does not count twice
    const context_shown = new Set(context_decisions.map((d) => d.id));
    const domain_decisions = [...this.index.decisions.values()]
      .filter((d) => !context_shown.has(d.meta.id) && domainMatches(d))
      .map((d) => ({
        id: d.meta.id,
        title: liveDecisionTitle(d),
        provenance: decisionProvenance(d),
        conflicts: conflicts.get(d.meta.id),
      }));
    // TE-0406: a lesson with no confirm inside lessons_stale_after drops
    // out of brief — the finding names it for a human to fix
    const lessonsStaleAfterMs = this.lessonsStaleAfterMs();
    // TE-0783: the item scope the scoped-lesson pick matches against —
    // a lesson whose whole scope hits it is that pick's delivery, so the
    // 'same app' signal below reads only the lessons it does not cover
    const lesson_item_scope = this.ruleScopeTargetBase(it, myTouches);
    // TE-0783: scan the lesson files once — the apps scope axis strings
    // collect for the K-b pass below, then each candidate carries the
    // App node ids they resolve to
    const lesson_scanned: {
      id: string;
      domain: string;
      line: string;
      date: string;
      scope_apps: string[];
    }[] = [];
    const lesson_app_names = new Set<string>();
    for (const f of await readdir(join(this.wsr.ws.plansDir, "lessons")).catch(() => [] as string[])) {
      if (!f.endsWith(".md")) continue;
      const domain = f.slice(0, -3);
      for (const { n, rec } of await liveLessonEntries(this.wsr.ws.plansDir, domain)) {
        // TE-0606 / RL2: a rule is delivered in the brief's rules: block,
        // never as a ranked domain lesson
        if (rec.fields.kind === RULE_KIND) continue;
        const at = Date.parse(rec.at);
        if (
          lessonsStaleAfterMs !== undefined &&
          Number.isFinite(at) &&
          this.clock.now() - at > lessonsStaleAfterMs
        ) {
          continue;
        }
        const line = liveLessonLine(rec);
        const scope = parseLessonScope(liveBody(rec));
        const scope_apps =
          scope !== undefined && scopeMatches(scope, lesson_item_scope)
            ? []
            : (scope?.apps ?? []).filter((s): s is string => typeof s === "string");
        for (const s of scope_apps) lesson_app_names.add(s);
        lesson_scanned.push({
          id: `${domain}#${n}`,
          domain,
          line,
          date: /^(\d{4}-\d{2}-\d{2})\s/.exec(line)?.[1] ?? "",
          scope_apps,
        });
      }
    }
    const lesson_app_ids = this.appIdsForNames([...lesson_app_names]);
    const lesson_candidates: (ContextCandidate & { line: string })[] = lesson_scanned.map((e) => ({
      id: e.id,
      title: e.line,
      domains: [e.domain],
      date: e.date,
      text: e.line,
      apps: [
        ...new Set(
          e.scope_apps.flatMap((s) => lesson_app_ids.get(s.trim().toLowerCase()) ?? []),
        ),
      ],
      line: `[#${e.domain}] ${e.line}`,
    }));
    // a lesson that ranks on age alone is noise for this item
    const context_lessons = rankContext(ctx_item, lesson_candidates)
      .filter((r) => r.reason !== "recent")
      .map((r) => ({
        ref: lessonShownRef(r.candidate.id),
        line: r.candidate.line,
        reason: contextReasonText(r),
        tier: r.tier,
        date: r.candidate.date ?? "",
      }));
    const done_items = [...this.index.items.values()].filter(
      (d) => d.meta.id !== it.meta.id && d.meta.status === DONE_STATUS,
    );
    const ranked_done = rankContext(
      ctx_item,
      done_items.map(
        (d): ContextCandidate => ({
          id: d.meta.id,
          item: d.meta.id,
          title: metaTitleText(d.meta),
          domains: d.meta.domains,
          touches: touchById.get(d.meta.id) ?? [],
          parent: parentIdOf(d),
          // TE-0783: the done item's resolved Apps — its Touches Apps and,
          // on a source type, its own `apps` field (TE-0768)
          apps: d.resolved_apps ?? [],
          date: historyRow(d).date,
        }),
      ),
    );
    // a done item that ranks on age alone is not similar — it stays out
    const similar = await Promise.all(
      ranked_done.filter((r) => r.reason !== "recent").map(
        async (r, i) => {
          const d = this.index.get(r.candidate.item!)!;
          return {
            ...historyRow(d),
            reason: contextReasonText(r),
            tier: r.tier,
            // only the shown top 3 pay the rejected-options file reads
            ...(i < 3 ? { rejected: (await this.rejectedOptionsOf(d)).slice(0, 3) } : {}),
          };
        },
      ),
    );
    // TE-0311 / K3: the stored results decorated with derived freshness —
    // the item page marks a stale result stale and shows its age
    const verify = await this.verifyView(it);

    const wsName = this.wsr.ws.config.name;
    const referenced_by = [...this.index.items.values()]
      .filter(
        (x) =>
          x.meta.id !== itemId &&
          x.meta.relates.some((r) => {
            try {
              const p = parseItemRef(r);
              return (p.workspace === undefined || p.workspace === wsName) && p.id === itemId;
            } catch {
              return false;
            }
          }),
      )
      .map((x) => ({ ref: x.meta.id, status: x.meta.status }));
    // TE-0801: the checks and the policy fold are computed once — the
    // policy line names the guideline checks (K-f) among them
    const checksView = await this.checksOf(it);
    const policyFold = this.itemPolicy(it);
    return {
      item: it.claim ? { ...it, claim: { ...it.claim, dead: this.claimDead(it.claim) } } : it,
      deps,
      dependents,
      decisions,
      targets,
      relates,
      found_by,
      found_here: it.found_here,
      linked_from: it.linked_from,
      plan_problems: it.plan_problems,
      referenced_by,
      question: it.meta.question,
      repo_context: await this.repoContextsOf(it),
      code_map: await this.codeMapsOf(myTouches),
      plan_goal,
      plan,
      submission,
      domain_decisions,
      context_decisions,
      context_lessons,
      similar,
      open_bugs,
      history: histAll,
      history_total: histAll.length,
      source,
      checks: checksView.checks,
      checks_waived: this.waivedChecksOf(it),
      // TE-0397 / K-f: the inherited review_questions a review must
      // answer — the reviewer reads them here, keys `answers` by source
      review_questions: this.inheritedQuestionsOf(it),
      verify,
      verify_stale: verify.some((r) => r.freshness !== "fresh") || undefined,
      verified: this.verifiedBadge(it),
      ops_jobs: this.opsJobsForItem(it),
      reviewUnblocks: this.wsr.ws.config.review_unblocks,
      autonomy: this.wsr.ws.config.autonomy,
      // TE-0801: the effective delegation policy — the fold with each
      // field's sources, and its one-line agent form
      policy: policyFold,
      policy_line: policyBriefLine({
        label: it.resolved_apps?.length ? it.resolved_apps.join(",") : "workspace",
        policy: policyFold,
        checks: this.guidelineCheckNames(checksView.checks),
      }),
      autoAcceptAt: this.autoAcceptAt(it),
      autoAcceptRule: this.autoAcceptRuleLabel(it),
      overlap: await this.touchOverlaps(itemId),
      // TE-0285: the item's message record — the Tell box lists them
      messages: await this.store.mailStore.list(itemId),
      ...(it.meta.type === FEATURE_TYPE ? { feature: await this.featureView(it) } : {}),
      // TE-0278: the human's action buttons on this item — the web bar draws
      // them; the answer comes from the kernel, not from page code
      actions: this.actions(itemId, "human"),
    };
  }

  /**
   * TE-0278 (B7): the actions `actor` may fire on the item now — the kernel's
   * availableActions over the same context store.perform would use, so an
   * `ok` entry's call is admitted and a refused entry's call throws `reason`.
   * The web action bar draws the entries whose pack row carries ui hints.
   */
  actions(id: string, actor: Session | "human") {
    const it = this.item(id);
    return availableActions(
      it.meta,
      this.actorFor(actor),
      {
        now: this.clock.iso(),
        claim: it.claim ?? null,
        depsDone: this.depsDone(it),
        holderAway: this.holderAway(it),
        planHold: it.paused_by,
        planHoldStatus: it.paused_status,
        priorBounces: undefined, // caps only pick the path, never the refusal
        escalation: {
          after: this.wsr.ws.config.escalate_after,
          max: this.wsr.ws.config.max_attempts,
        },
        reviewModels: this.wsr.ws.config.review_models,
        // TE-0541 / SV5: the unit_approver gate resolves the node's
        // effective unit off the index — the same scope perform fills
        phaseScope: {
          pack: this.index.packOf(it) ?? PACK,
          inherited: it.inherited ?? [],
          nodes: this.index.items,
        },
        // TE-0764: the app_linked verdict — the approve probe refuses a
        // no-App draft the same way the real call would
        appLink: this.appLinkCheck(it),
      },
      this.index.packOf(it),
    );
  }

  /**
   * TE-0764: the perform ctx field approve_plan's app_linked reads — the
   * verdict is computed inside the store's write queue off the live
   * index, so a rescope between the call and the write still counts.
   */
  private appLinkCtx(id: string) {
    return {
      appLink: () => {
        const cur = this.index.get(id);
        return cur ? this.appLinkCheck(cur) : { holds: true };
      },
    };
  }

  /**
   * A feature's derived lifecycle (GL-0331, DESIGN §15.1): `planned` while no
   * part is done, `in_progress` once work lands, `done` when every part is
   * finished and no problem stays open (TE-0174). It maps the featureQuality
   * roll-up (TE-0254): `done` is complete and clean, `in_progress` is
   * incomplete work or an open problem, `planned` is everything else — no
   * second status model.
   */
  async featureStatus(it: IndexedItem): Promise<FeatureStatus> {
    const q = featureQuality(it, this.index.items);
    if (q.completion === "complete" && q.correctness === "clean") return DONE_STATUS as FeatureStatus;
    if (q.completion === "incomplete" || q.completion === "complete") return PROGRESS_STATUS as FeatureStatus;
    return "planned";
  }

  /**
   * The feature page's payload: derived status, the featureQuality roll-up
   * (TE-0254), progress, the plans that name it with their own progress,
   * open found problems under those plans, and the ideas it came from.
   */
  async featureView(it: IndexedItem) {
    const plans = (it.feature_plans ?? []).map((pid) => {
      const p = this.index.items.get(pid);
      return {
        id: pid,
        title: p?.meta.title ?? pid,
        status: p?.meta.status ?? "unknown",
        plan_state: p?.plan_state,
        done: p?.plan_progress?.done ?? 0,
        total: p?.plan_progress?.total ?? 0,
      };
    });
    // problems under the plans: found_here items plus problem parts — the
    // same set planProblems counts, kept as a list for the page
    const problems = new Map<string, { id: string; title: string; status: string }>();
    for (const pid of it.feature_plans ?? []) {
      for (const p of this.index.planProblemItems(pid)) problems.set(p.id, p);
    }
    const ideas = it.meta.relates
      .map((ref) => {
        try {
          return this.index.items.get(parseItemRef(ref).id);
        } catch {
          return undefined;
        }
      })
      .filter((d): d is IndexedItem => isSourceType(d?.meta.type))
      .map((d) => ({ id: d.meta.id, title: d.meta.title, idea_state: d.idea_state }));
    return {
      status: await this.featureStatus(it),
      quality: featureQuality(it, this.index.items),
      progress: it.feature_progress ?? { done: 0, total: 0 },
      plans,
      problems: [...problems.values()],
      ideas,
    };
  }

  /** Feature id → derived status, for the items list. */
  async featureStatusMap(): Promise<Map<string, string>> {
    const feats = [...this.index.items.values()].filter((i) => i.meta.type === FEATURE_TYPE);
    const out = new Map<string, string>();
    for (const f of feats) out.set(f.meta.id, await this.featureStatus(f));
    return out;
  }

  /**
   * `te vision` (TE-0256): the feature coverage report — every feature's
   * featureQuality roll-up (TE-0254) plus the graph's missing links:
   * a feature no plan names, an active plan naming no feature, a problem
   * item with neither parent nor found_by, an active work item with no
   * parent, and a done item whose depends_on is not finished. Read-only —
   * the index alone answers: nothing is written and no check, probe or
   * runtime command runs. Archived items stay hidden like in every list.
   */
  async vision() {
    const finished = (s: Status) => isTerminal(s);
    // approved work not parked and not finished — an agent can pick it up
    const active = (it: IndexedItem) =>
      it.meta.status === READY_STATUS ||
      it.meta.status === PROGRESS_STATUS ||
      it.meta.status === REVIEW_STATUS ||
      it.meta.status === AWAIT_STATUS;
    // types an agent can hold a claim on — epics are plans, the rest are records
    const workTypes = CLAIMABLE_TYPES;

    const items = [...this.index.items.values()]
      .filter((it) => !it.meta.archived)
      .sort((a, b) => compareIds(a.meta.id, b.meta.id));
    const gaps: { kind: string; id: string; title: string; status: Status; detail?: string }[] = [];
    const gap = (kind: string, it: IndexedItem, detail?: string) =>
      gaps.push({
        kind,
        id: it.meta.id,
        title: it.meta.title,
        status: it.meta.status,
        ...(detail ? { detail } : {}),
      });

    const features = [];
    for (const f of items) {
      if (f.meta.type !== FEATURE_TYPE || f.meta.status === DROPPED_STATUS) continue;
      const quality = featureQuality(f, this.index.items);
      features.push({
        id: f.meta.id,
        title: f.meta.title,
        status: await this.featureStatus(f),
        quality,
      });
      if (!(f.feature_plans ?? []).length) gap("feature_no_plan", f);
    }
    for (const it of items) {
      const m = it.meta;
      if (isContainerType(m.type) && !m.feature && active(it)) gap("plan_no_feature", it);
      if (isProblemItem(m) && !finished(m.status) && !m.parent && !(m.found_by ?? []).length)
        gap("problem_unlinked", it);
      if (workTypes.has(m.type) && active(it) && !m.parent) gap("work_no_parent", it);
      if (m.status === DONE_STATUS) {
        const open = m.depends_on.filter((ref) => {
          let status: Status | undefined;
          try {
            const p = parseItemRef(ref);
            status =
              (p.workspace ? undefined : this.index.get(p.id)?.meta.status) ??
              this.links?.statusOf(ref);
          } catch {
            return false; // unparseable ref → a validator finding, not a gap
          }
          return status !== undefined && !finished(status);
        });
        if (open.length) gap("done_open_deps", it, `unfinished deps: ${open.join(", ")}`);
      }
    }
    gaps.sort((a, b) => a.kind.localeCompare(b.kind) || compareIds(a.id, b.id));
    return { features, gaps };
  }

  /**
   * The item's `**Touches:**` entries — the overlay task file for overlay
   * items, the item file itself otherwise (GL-0326).
   */
  private async touchesOf(it: IndexedItem): Promise<Touch[]> {
    let text = "";
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      text =
        (await resolveSource(this.wsr.ws.root, it.meta.id, it.meta.source))?.text ?? "";
    } else {
      text = await readFile(join(this.wsr.ws.plansDir, it.path), "utf8").catch(() => "");
    }
    return parseTouches(text);
  }

  /**
   * TE-0888: count the own and foreign Apps a Touches resolution reached.
   * Only an exactly-resolved entry counts — unknown and ambiguous prefixes
   * keep their existing refusal. The ownership split itself lives in
   * core/ops/apps so write time, approval and validation share one rule.
   */
  private touchOwnership(res: ReturnType<Index["resolveFieldKeys"]>) {
    return ownershipOfResolution(res, this.wsr.ws.name);
  }

  /**
   * TE-0888: the registry inputs appOwnerFindings reads — the registered
   * workspace names from ~/.teamengage/workspaces.yaml (the validating
   * workspace counts as registered even when the file missed it), and
   * the copies of an App id the other loaded workspaces hold. Either
   * piece absent keeps its check dormant — a single-workspace test rig
   * reports nothing.
   */
  private appOwnerValidateOpts(): Pick<
    ValidateOpts,
    "registeredWorkspaces" | "foreignAppCopies"
  > {
    let registered: string[] | undefined;
    try {
      registered = Object.keys(loadRegistry(this.home).workspaces);
    } catch {
      registered = undefined;
    }
    if (
      registered !== undefined &&
      !registered.some((n) => sameWorkspaceName(n, this.wsr.ws.name))
    ) {
      registered.push(this.wsr.ws.name);
    }
    const foreignAppCopies = this.workspaces
      ? (appId: string): { workspace: string; owner?: string }[] => {
          const lower = appId.toLowerCase();
          const copies: { workspace: string; owner?: string }[] = [];
          for (const [, other] of this.workspaces ?? []) {
            if (other === this.wsr || sameWorkspaceName(other.ws.name, this.wsr.ws.name)) continue;
            for (const n of other.store.idx.items.values()) {
              if ((n.pack ?? other.store.idx.pack) !== APPS_PACK) continue;
              if (n.meta.id.toLowerCase() !== lower) continue;
              const owner = appOwnerOf(n.meta);
              copies.push({ workspace: other.ws.name, ...(owner !== undefined ? { owner } : {}) });
              break;
            }
          }
          return copies;
        }
      : undefined;
    return {
      ...(registered?.length ? { registeredWorkspaces: registered } : {}),
      ...(foreignAppCopies !== undefined ? { foreignAppCopies } : {}),
    };
  }

  /**
   * TE-0766 / TE-0759: the Touches→App write-time rules. Every stored
   * `repo: path` prefix resolves through the K-b resolver — an unknown
   * or ambiguous prefix refuses and names the nearest App; a case-only
   * miss is rewritten to the App key's own case; empty or TBD Touches
   * with no cross-cutting mark only warns (the draft may still say TBD —
   * approval is the gate that refuses it). Containers and sources are
   * exempt from the warning: a plan's Apps derive from its children, and
   * a source document never faces approval. Dormant when the item's pack
   * has no live resolve relation on the touches field — no apps pack.
   */
  private touchesAppCheck(
    pack: Pack,
    type: string,
    touches: string[] | undefined,
    hint: { title?: string; summary?: string; domains?: string[] },
    what: string,
  ): { touches?: string[]; warning?: string } {
    const values = touches ?? [];
    const res = this.index.resolveFieldKeys(pack, TOUCHES_FIELD, values);
    if (res.dormant) return { touches };
    const nearest = () => {
      const apps = res.nodes.map((n) => {
        const m = n.meta as unknown as Record<string, unknown>;
        return {
          id: n.meta.id,
          repo: typeof m.repo === "string" ? m.repo : undefined,
          aliases: Array.isArray(m.aliases)
            ? m.aliases.filter((a): a is string => typeof a === "string")
            : undefined,
          domains: n.meta.domains,
        };
      });
      return rankApps(
        apps,
        {
          strong: `${hint.title ?? ""}\n${(hint.domains ?? []).join(" ")}`,
          lead: hint.summary ?? "",
          body: "",
        },
        { max: 1 },
      )[0];
    };
    const nearText = () => {
      const n = nearest();
      return n ? ` — nearest App: ${n}` : "";
    };
    let marked = false;
    let resolved = false;
    const out = values.map((raw, i) => {
      // the cross-cutting mark is not a key candidate (TE-0762 parses it)
      if (crossCuttingMark(raw) !== undefined) {
        marked = true;
        return raw;
      }
      const r = res.results[i];
      if (r.candidate === undefined) return raw;
      if (r.matches.length === 0) {
        throw new ValidationError(
          `${what}: touches prefix '${r.candidate}' matches no App${nearText()} — ` +
            `fix the prefix, or the App record's keys/aliases`,
        );
      }
      if (r.matches.length > 1) {
        throw new ValidationError(
          `${what}: touches prefix '${r.candidate}' matches ${r.matches.length} Apps ` +
            `(${r.matches.map((m) => m.id).join(", ")})${nearText()} — the prefix is ambiguous`,
        );
      }
      resolved = true;
      const m = r.matches[0];
      // case is converted, never refused — store the App key's own case
      return m.key === r.candidate ? raw : `${m.key}${r.tail}`;
    });
    // TE-0888: foreign Apps may be touched only beside an own App. The
    // human's cross-cutting mark keeps its effect and skips this gate.
    if (!marked) {
      const ownership = this.touchOwnership(res);
      if (ownership.foreignOnly) {
        throw new ValidationError(`${what}: ${foreignOnlyTouchesText(ownership.foreign)}`);
      }
    }
    if (!resolved && !marked && !isContainerType(type) && !isSourceType(type)) {
      return {
        touches: touches === undefined ? undefined : out,
        warning:
          `${what}: no App — Touches is empty or TBD; approval will refuse it` +
          nearText() +
          ` — name a Touches prefix, or mark 'cross-cutting — <reason>'`,
      };
    }
    return { touches: touches === undefined ? undefined : out };
  }

  /**
   * TE-0768: the `apps` field's write-time rules — the same K-b lookup
   * touchesAppCheck runs, on the bare App names an idea, discussion or
   * decision stores (the relation resolves `keys`, no path part). An
   * unknown or ambiguous name refuses naming the nearest App; a
   * case-only miss stores the App key's own case; repeats collapse.
   * Dormant when the pack declares no live resolve relation on `apps` —
   * no apps pack.
   */
  private appsFieldCheck(
    pack: Pack,
    values: unknown,
    hint: { title?: string; summary?: string; domains?: string[] },
    what: string,
  ): { apps?: string[] } {
    if (values === undefined) return {};
    if (!Array.isArray(values) || values.some((v) => typeof v !== "string")) {
      throw new ValidationError(`${what}: apps must be a list of App names`);
    }
    const raw = values as string[];
    const res = this.index.resolveFieldKeys(pack, "apps", raw);
    if (res.dormant) return { apps: raw };
    const nearest = () => {
      const apps = res.nodes.map((n) => {
        const m = n.meta as unknown as Record<string, unknown>;
        return {
          id: n.meta.id,
          repo: typeof m.repo === "string" ? m.repo : undefined,
          aliases: Array.isArray(m.aliases)
            ? m.aliases.filter((a): a is string => typeof a === "string")
            : undefined,
          domains: n.meta.domains,
        };
      });
      return rankApps(
        apps,
        {
          strong: `${hint.title ?? ""}\n${(hint.domains ?? []).join(" ")}`,
          lead: hint.summary ?? "",
          body: "",
        },
        { max: 1 },
      )[0];
    };
    const nearText = () => {
      const n = nearest();
      return n ? ` — nearest App: ${n}` : "";
    };
    const out: string[] = [];
    for (const [i, entry] of raw.entries()) {
      const s = entry.trim();
      if (!s) continue;
      const r = res.results[i];
      if (r.candidate === undefined) {
        // only the cross-cutting mark reaches here — it is Touches
        // vocabulary, never an App name
        throw new ValidationError(`${what}: apps '${entry}' is not an App name`);
      }
      if (r.matches.length === 0) {
        throw new ValidationError(
          `${what}: apps '${r.candidate}' matches no App${nearText()} — ` +
            `fix the name, or the App record's keys/aliases`,
        );
      }
      if (r.matches.length > 1) {
        throw new ValidationError(
          `${what}: apps '${r.candidate}' matches ${r.matches.length} Apps ` +
            `(${r.matches.map((m) => m.id).join(", ")})${nearText()} — the name is ambiguous`,
        );
      }
      // case is converted, never refused — store the App key's own case
      out.push(r.matches[0].key);
    }
    return { apps: [...new Set(out)] };
  }

  /**
   * TE-0783: stored App names → App node ids for the 'same app' rank
   * signal — a decision record's `apps:` strings and a lesson scope's
   * apps axis carry names and aliases, never node ids. The same K-b
   * `apps` relations the write path resolves through (TE-0768), run once
   * over the whole collected set; the map keys are the trimmed,
   * lowercased input strings. Dormant without the apps pack — every
   * lookup answers no ids and the ranking is unchanged.
   */
  private appIdsForNames(values: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const uniq = [...new Set(values.map((v) => v.trim()).filter(Boolean))];
    if (!uniq.length) return out;
    const declaring = this.index
      .loadedPacks()
      .filter((p) =>
        (p.relations ?? []).some((r) => r.field === "apps" && r.resolve !== undefined),
      );
    for (const p of declaring) {
      const res = this.index.resolveFieldKeys(p, "apps", uniq);
      if (res.dormant) continue;
      res.results.forEach((r, i) => {
        const key = uniq[i]!.toLowerCase();
        const ids = out.get(key) ?? [];
        for (const m of r.matches) if (!ids.includes(m.id)) ids.push(m.id);
        out.set(key, ids);
      });
    }
    return out;
  }

  /**
   * TE-0784: the Apps the item's Apps reach through the apps pack's
   * `uses` edges — a breadth-first walk `knowledge_uses_hops` deep
   * (default 1; 0 turns the signal off). Each entry names the used App
   * node id and the App whose `uses` edge reached it — the 'used app'
   * reason prints both. An entry that resolves to no node, or to a node
   * the relation's `to` does not admit, contributes nothing; dormant
   * without the apps pack.
   */
  private usedAppsOf(appIds: string[], hops: number): { id: string; via: string }[] {
    if (hops <= 0 || appIds.length === 0) return [];
    const out = new Map<string, string>();
    const visited = new Set(appIds);
    let frontier = [...new Set(appIds)];
    for (let depth = 0; depth < hops && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        const node =
          this.index.items.get(id) ??
          this.index.duplicateNodes.find((d) => d.meta.id === id);
        const pack = node ? this.index.packOf(node) : undefined;
        // the node's own pack's App-edge relation — the field its type
        // declares whose `to` names the apps pack; pack data picks it,
        // so no relation or type literal lives here
        const type_fields = new Set(
          pack && node ? (typeSpec(pack, node.meta.type)?.fields ?? []) : [],
        );
        const rel = pack?.relations?.find(
          (r) =>
            type_fields.has(r.field) &&
            (r.to ?? []).some((t) => (parseToType(t).pack ?? pack.name) === APPS_PACK),
        );
        if (!node || !pack || !rel) continue;
        for (const edge of relationEdgeEntries(node.meta, rel)) {
          const target = this.appNodeForUsesRef(edgeRef(edge), rel, pack.name);
          if (!target || visited.has(target.meta.id)) continue;
          visited.add(target.meta.id);
          out.set(target.meta.id, id);
          next.push(target.meta.id);
        }
      }
      frontier = next;
    }
    return [...out.entries()]
      .map(([id, via]) => ({ id, via }))
      .sort((a, b) => compareIds(a.id, b.id) || compareIds(a.via, b.via));
  }

  /**
   * TE-0784: one `uses` entry → the App node it names — the node id
   * first, then the App type's declared keys (repo, aliases) like every
   * other App name resolves. Only a node the relation's `to` admits
   * answers; anything else is no edge.
   */
  private appNodeForUsesRef(
    ref: string,
    rel: PackRelation,
    ownerPack: string,
  ): IndexedItem | undefined {
    if (typeof ref !== "string") return undefined;
    const id = ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref;
    const key = id.trim().toLowerCase();
    if (!key) return undefined;
    const admits = (node: IndexedItem) =>
      targetAllowed(rel, ownerPack, {
        pack: node.pack ?? this.index.pack,
        type: node.meta.type,
      });
    const direct =
      this.index.items.get(id) ??
      this.index.duplicateNodes.find((d) => d.meta.id === id);
    if (direct && admits(direct)) return direct;
    for (const node of this.index.items.values()) {
      if ((node.pack ?? this.index.pack) !== APPS_PACK) continue;
      const pack = this.index.packOf(node);
      if (!pack) continue;
      if (!keyValues(pack, node.meta).some((k) => k.toLowerCase() === key)) continue;
      if (admits(node)) return node;
    }
    return undefined;
  }

  /**
   * TE-0767: the domain names a set of App node ids carries — the union
   * an item stores so it inherits its Apps' topics. An unknown id or an
   * App with no domains contributes nothing; dormant without the apps
   * pack because resolved_apps and the touches matches are empty then.
   */
  private appDomainNames(ids: Iterable<string>): string[] {
    const out: string[] = [];
    for (const id of ids) {
      const node =
        this.index.items.get(id) ?? this.index.duplicateNodes.find((d) => d.meta.id === id);
      for (const d of node?.meta.domains ?? []) {
        const n = normalizeDomain(d);
        if (n && !out.includes(n)) out.push(n);
      }
    }
    return out;
  }

  /**
   * TE-0767: the App node ids a Touches list resolves to through the K-b
   * resolver — the same matches touchesAppCheck judges, collected instead
   * of refused (an ambiguous prefix already threw there). Dormant
   * without the apps pack; the cross-cutting mark resolves to nothing.
   */
  private touchesAppIds(pack: Pack, touches: string[] | undefined): string[] {
    const res = this.index.resolveFieldKeys(pack, TOUCHES_FIELD, touches ?? []);
    if (res.dormant) return [];
    const ids = new Set<string>();
    for (const r of res.results) for (const m of r.matches) ids.add(m.id);
    return [...ids];
  }

  /**
   * TE-0786: the Apps an item resolves to — the default binding new
   * knowledge takes when the caller declares none. The stored strings
   * are the App nodes' own ids, which are K-b keys like every other
   * `apps` value. A cross-cutting item (TE-0762) and an item whose
   * Touches resolve no App bind to nothing.
   */
  private resolvedAppIds(it: IndexedItem | undefined): string[] {
    if (!it || it.cross_cutting !== undefined) return [];
    return it.resolved_apps ?? [];
  }

  /** TE-0786: the union of the Apps a session's live claims resolve to — remember's default binding. */
  private sessionClaimAppIds(session: Session): string[] {
    const ids = new Set<string>();
    for (const c of this.index.claims.values()) {
      if (c.holder !== session.id || c.conflicted) continue;
      for (const a of this.resolvedAppIds(this.index.get(c.item))) ids.add(a);
    }
    return [...ids].sort(compareIds);
  }

  /* --- Session focus (TE-0793) ------------------------------------------ */

  /**
   * The canonical App ids a session focus names in THIS workspace — each
   * entry resolves through the App documents' id, repo and aliases
   * (compare is case-insensitive); an unknown name keeps its own text.
   * Undefined when nothing filters: no session, no focus Apps, or
   * scope=all widened the call.
   */
  private focusAppIdSet(session: Session | undefined, scope?: string): Set<string> | undefined {
    if (scope?.trim().toLowerCase() === "all") return undefined;
    const raw = session?.focus?.apps;
    if (!raw?.length) return undefined;
    let docs: ReturnType<typeof loadApps> = [];
    try {
      docs = loadApps(this.wsr.ws.root);
    } catch {
      /* no apps pack — the names compare literally */
    }
    const ids = new Set<string>();
    for (const name of raw) {
      const n = name.trim().toLowerCase();
      if (!n) continue;
      const doc = docs.find(
        (a) =>
          a.error === undefined &&
          (a.id.toLowerCase() === n ||
            a.repo?.toLowerCase() === n ||
            (a.aliases ?? []).some((al) => al.toLowerCase() === n)),
      );
      ids.add((doc?.id ?? name.trim()).toLowerCase());
    }
    return ids.size ? ids : undefined;
  }

  /**
   * Does the session focus keep `it` in view? `apps` undefined (no focus
   * Apps or scope=all), an item with no resolved App and a cross-cutting
   * item (TE-0762) all pass; otherwise one of the item's resolved Apps
   * must be in the focus set.
   */
  private focusMatch(it: IndexedItem, apps: Set<string> | undefined): boolean {
    if (!apps) return true;
    if (it.cross_cutting !== undefined) return true;
    if (!it.resolved_apps?.length) return true;
    return it.resolved_apps.some((a) => apps.has(a.toLowerCase()));
  }

  /**
   * The reply line a focused search/query/next ends with — '' when no App
   * filter applied (no focus Apps, or scope=all widened the call). Names
   * the apps as the session pinned them.
   */
  focusNote(session: Session | undefined, scope?: string): string {
    if (scope?.trim().toLowerCase() === "all") return "";
    const apps = session?.focus?.apps?.map((a) => a.trim()).filter(Boolean);
    if (!apps?.length) return "";
    return `filtered to focus ${apps.join(", ")} — scope=all to widen`;
  }

  /**
   * TE-0794: the 'outside focus' gate for writes — propose into another
   * workspace, propose/rescope Touches on an App outside the focus Apps,
   * claim of an item whose Apps are all outside it. `reasons` names what
   * leaves the focus; each call site phrases its own. Unlocked → the
   * warning line 'outside focus <apps>: <reason>' the reply carries and
   * the call still runs; locked → `refuse` throws with the same line and
   * the next step 'ask the human to change the focus'. No focus, or no
   * reasons, answers undefined.
   */
  private focusOutside(
    session: Session | undefined,
    reasons: string[],
    refuse: (line: string) => TeError,
  ): string | undefined {
    const focus = session?.focus;
    if (!focus || reasons.length === 0) return undefined;
    const label = focus.apps.length ? focus.apps.join(", ") : focus.workspace;
    const line = `outside focus ${label}: ${reasons.join("; ")}`;
    if (focus.locked) {
      throw refuse(line).withNext("ask the human to change the focus");
    }
    return line;
  }

  /**
   * TE-0789: what an App teaches an agent — the persona skill it names,
   * the rules and lessons its `apps` scope binds, the guidelines whose
   * applies_to names it, the decisions/ideas/discussions bound through
   * the App-link relations (TE-0768), and the lesson-file memories
   * scoped to it. Read-only: stale (lessons_stale_after), conflict
   * (conflicts_with) and unused (lesson_unused_after — no lessons_used
   * hit) marks ride the entries. Dormant without the apps pack — the
   * binding lookups answer empty and only the document fields show.
   */
  async appKnowledge(appRef: string): Promise<AppKnowledgeView> {
    const root = this.wsr.ws.root;
    const docs = loadApps(root);
    const doc = resolveAppDoc(docs, appRef);
    let node = resultNode(this.index, appRef);
    if (!node && doc) {
      node =
        this.index.get(doc.id) ??
        this.index.duplicateNodes.find((d) => d.meta.id === doc.id);
    }
    if (!node && !doc) throw new NotFoundError(`no app '${appRef}' under apps/`);
    const appId = node?.meta.id ?? doc!.id;
    const appMeta = node?.meta as unknown as Record<string, unknown> | undefined;
    const appPack = node ? this.index.packOf(node) : undefined;

    // TE-0785: the persona skill — `skill` names a workspace skill node;
    // the lookup is case-insensitive and prints the skill's own case
    const skillRaw = typeof appMeta?.skill === "string" ? appMeta.skill.trim() : "";
    let skill: AppKnowledgeSkill | undefined;
    if (skillRaw) {
      const names = workspaceSkillNames(this.index.loadedPacks(), this.index.items.values());
      let skillItem: string | undefined;
      for (const it of this.index.items.values()) {
        const p = this.index.packOf(it);
        const files = p === undefined ? undefined : typeSpec(p, it.meta.type)?.files;
        if (files === undefined || !files.startsWith("skills/") || !files.endsWith("SKILL.md")) {
          continue;
        }
        const declared = (it.meta as unknown as Record<string, unknown>).name;
        const own = [it.meta.id, typeof declared === "string" ? declared : ""];
        if (own.some((s) => s.toLowerCase() === skillRaw.toLowerCase())) {
          skillItem = it.meta.id;
          break;
        }
      }
      const ref = names.get(skillRaw.toLowerCase());
      skill = {
        name: ref?.name ?? skillRaw,
        ...(ref !== undefined ? { status: ref.status } : {}),
        ...(skillItem !== undefined ? { item: skillItem } : {}),
      };
    }

    // the names a guideline's applies_to `to` may carry — the App's node
    // id plus every declared key (repo, aliases), like every other App ref
    const appKeys = new Set<string>([appId.toLowerCase()]);
    if (doc) {
      for (const k of [doc.id, doc.repo, ...(doc.aliases ?? [])]) {
        if (typeof k === "string" && k) appKeys.add(k.toLowerCase());
      }
    }
    if (node && appPack) {
      for (const k of keyValues(appPack, node.meta)) appKeys.add(k.toLowerCase());
    }
    const guidelines: AppKnowledgeEntry[] = [];
    for (const it of this.index.items.values()) {
      const p = this.index.packOf(it);
      if (p?.name !== APPS_PACK) continue;
      if (!typeSpec(p, it.meta.type)?.files?.endsWith(".guideline.md")) continue;
      if (p.terminal.has(String(it.meta.status))) continue;
      const raw = (it.meta as unknown as Record<string, unknown>).applies_to;
      const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
      const hit = entries.some((e) => appKeys.has(edgeRef(e).trim().toLowerCase()));
      if (!hit) continue;
      guidelines.push({
        ref: it.meta.id,
        title: it.meta.title,
        at: it.meta.created,
        item: it.meta.id,
        status: String(it.meta.status),
      });
    }

    // decisions bound through their own `apps:` strings or their owner
    // item's resolved Apps — the same union the brief's 'same app' rank reads
    const decision_names = new Set<string>();
    for (const d of this.index.decisions.values()) {
      for (const v of decisionAppNames(d)) decision_names.add(v);
    }
    const decision_ids = this.appIdsForNames([...decision_names]);
    const conflicts = conflictingDecisionIds(this.index);
    const decisions: AppKnowledgeEntry[] = [];
    for (const d of this.index.decisions.values()) {
      // a superseded decision is not live — its correction carries the value
      if (recordOfDecision(d).fields.superseded === true) continue;
      const named = decisionAppNames(d).some((v) =>
        (decision_ids.get(v.trim().toLowerCase()) ?? []).includes(appId),
      );
      let owner: string | undefined;
      let owner_apps: string[] = [];
      try {
        owner = parseItemRef(d.meta.item).id;
        owner_apps = this.index.get(owner)?.resolved_apps ?? [];
      } catch {
        /* not a parseable item ref — the record's own apps still count */
      }
      if (!named && !owner_apps.includes(appId)) continue;
      const against = conflicts.get(d.meta.id);
      decisions.push({
        ref: d.meta.id,
        title: liveDecisionTitle(d),
        at: d.meta.created,
        ...(owner !== undefined ? { item: owner } : {}),
        ...(against !== undefined
          ? { marks: ["conflict"], note: `conflicts with ${against.join(", ")}` }
          : {}),
      });
    }

    // ideas and discussions bound through the App-link relations —
    // resolved_apps is the index's own answer for every source type
    const ideas: AppKnowledgeEntry[] = [];
    const discussions: AppKnowledgeEntry[] = [];
    for (const it of this.index.items.values()) {
      if (!it.resolved_apps?.includes(appId)) continue;
      const entry: AppKnowledgeEntry = {
        ref: it.meta.id,
        title: it.meta.title,
        at: it.meta.created,
        item: it.meta.id,
        status: String(it.meta.status),
      };
      if (it.meta.type === IDEA_TYPE) ideas.push(entry);
      else if (it.meta.type === DISCUSSION_TYPE) discussions.push(entry);
    }

    // the lesson-file records — rules, lessons and memories whose apps
    // scope names the App; one K-b pass resolves every stored name
    const records: {
      domain: string;
      n: number;
      rec: KernelRecord;
      kind: string;
      scope_apps: string[];
    }[] = [];
    const record_names = new Set<string>();
    for (const f of await readdir(join(this.wsr.ws.plansDir, "lessons")).catch(
      () => [] as string[],
    )) {
      if (!f.endsWith(".md")) continue;
      const domain = f.slice(0, -3);
      for (const { n, rec } of await liveLessonEntries(this.wsr.ws.plansDir, domain)) {
        const scope =
          (rec.fields.scope as LessonScope | undefined) ?? parseLessonScope(liveBody(rec));
        const scope_apps = (scope?.apps ?? []).filter(
          (s): s is string => typeof s === "string",
        );
        for (const s of scope_apps) record_names.add(s);
        records.push({
          domain,
          n,
          rec,
          kind: String(rec.fields.kind ?? "lesson"),
          scope_apps,
        });
      }
    }
    const record_ids = this.appIdsForNames([...record_names]);
    const stale_after = this.lessonsStaleAfterMs();
    const unused_after = this.lessonUnusedAfterMs();
    const review_after = this.memoryReviewAfterMs();
    const now = this.clock.now();
    const shown = new Map<string, number>();
    if (unused_after > 0) {
      for (const [key, obs] of this.lessonShownStore().list()) {
        const at = Date.parse(obs.observed_at);
        if (Number.isFinite(at)) shown.set(lessonShownRef(key), at);
      }
    }
    const rules: AppKnowledgeEntry[] = [];
    const lessons: AppKnowledgeEntry[] = [];
    const memory: AppKnowledgeEntry[] = [];
    for (const r of records) {
      const bound = r.scope_apps.some((s) =>
        (record_ids.get(s.trim().toLowerCase()) ?? []).includes(appId),
      );
      if (!bound) continue;
      const ref = `#${r.domain}:${r.n}`;
      const at = Date.parse(r.rec.at);
      const marks: string[] = [];
      if (
        r.kind !== "preference" &&
        r.kind !== "fact" &&
        stale_after !== undefined &&
        Number.isFinite(at) &&
        now - at > stale_after
      ) {
        marks.push("stale");
      }
      if (
        (r.kind === "preference" || r.kind === "fact") &&
        review_after > 0 &&
        Number.isFinite(at) &&
        now - at > review_after
      ) {
        marks.push("unconfirmed");
      }
      const last_shown = shown.get(ref);
      const unused_base = last_shown ?? (Number.isFinite(at) ? at : undefined);
      if (unused_after > 0 && unused_base !== undefined && now - unused_base > unused_after) {
        marks.push("unused");
      }
      const entry: AppKnowledgeEntry = {
        ref,
        title: lessonTextOf(liveBody(r.rec)),
        at: r.rec.at,
        kind: r.kind,
        ...(marks.length ? { marks } : {}),
      };
      if (r.kind === RULE_KIND) rules.push(entry);
      else if (r.kind === "preference" || r.kind === "fact") memory.push(entry);
      else lessons.push(entry);
    }

    const byDate = (a: AppKnowledgeEntry, b: AppKnowledgeEntry) =>
      (b.at ?? "").localeCompare(a.at ?? "") || a.ref.localeCompare(b.ref);
    for (const list of [rules, lessons, guidelines, decisions, ideas, discussions, memory]) {
      list.sort(byDate);
    }
    const aliases = appMeta?.aliases ?? doc?.aliases;
    return {
      app: {
        id: appId,
        title: node?.meta.title ?? doc?.title,
        repo: (typeof appMeta?.repo === "string" && appMeta.repo) || doc?.repo,
        aliases: Array.isArray(aliases)
          ? aliases.filter((a): a is string => typeof a === "string")
          : undefined,
        file: doc?.file,
      },
      ...(skill !== undefined ? { skill } : {}),
      rules,
      lessons,
      guidelines,
      decisions,
      ideas,
      discussions,
      memory,
    };
  }

  // ---- delegation policy display (TE-0801) --------------------------------

  /** node id → [id, ...aliases] — every name an `app_policies` key may use. */
  private policyAppNames(nodeId: string): string[] {
    const node =
      this.index.items.get(nodeId) ??
      this.index.duplicateNodes.find((d) => d.meta.id === nodeId);
    if (!node) return [nodeId];
    const m = node.meta as unknown as Record<string, unknown>;
    const aliases = Array.isArray(m.aliases)
      ? m.aliases.filter((a): a is string => typeof a === "string")
      : [];
    return [nodeId, ...aliases];
  }

  /** The item's effective delegation policy — the TE-0797 fold over its resolved Apps, their groups and its domain policies. */
  itemPolicy(it: IndexedItem): ReturnType<typeof foldPolicy> {
    return foldPolicy(
      {
        apps: it.resolved_apps ?? [],
        domains: it.meta.domains,
        cross_cutting: it.cross_cutting !== undefined,
      },
      this.wsr.ws.config,
      (id) => this.policyAppNames(id),
    );
  }

  /**
   * The guideline checks (K-f) landing on the item — each inherited
   * check whose projecting source node is an apps-pack guideline. The
   * policy line names them so the agent sees the App's extra gate.
   */
  private guidelineCheckNames(checks: BriefCheck[]): string[] {
    const out: string[] = [];
    for (const c of checks) {
      if (!c.inherited_from) continue;
      const src =
        this.index.get(c.inherited_from) ??
        this.index.duplicateNodes.find((d) => d.meta.id === c.inherited_from);
      if (!src) continue;
      const p = this.index.packOf(src);
      if (p?.name !== APPS_PACK) continue;
      if (!typeSpec(p, src.meta.type)?.files?.endsWith(".guideline.md")) continue;
      out.push(c.name);
    }
    return out;
  }

  /**
   * TE-0801: the one policy line brief, claim and start print —
   * `policy: <apps|workspace> — <what you may do>; min tier …; deep
   * review; check <guideline check>`. `checks` lets a caller that already
   * loaded the item's checks hand them over instead of a second read.
   */
  async policyLineOf(it: IndexedItem, checks?: BriefCheck[]): Promise<string> {
    const fold = this.itemPolicy(it);
    const list = checks ?? (await this.checksOf(it)).checks;
    return policyBriefLine({
      label: it.resolved_apps?.length ? it.resolved_apps.join(",") : "workspace",
      policy: fold,
      checks: this.guidelineCheckNames(list),
    });
  }

  /**
   * TE-0801: an App's delegation policy for the App page — the
   * `app_policies` entries naming it, the `group:<name>` policies whose
   * group lists it, the workspace default, and the effective fold
   * (`te policy show <app>` data). Same ref resolution as appKnowledge.
   */
  async appPolicy(appRef: string): Promise<AppPolicyView> {
    const docs = loadApps(this.wsr.ws.root);
    const doc = resolveAppDoc(docs, appRef);
    let node = resultNode(this.index, appRef);
    if (!node && doc) {
      node =
        this.index.get(doc.id) ??
        this.index.duplicateNodes.find((d) => d.meta.id === doc.id);
    }
    if (!node && !doc) throw new NotFoundError(`no app '${appRef}' under apps/`);
    const appId = node?.meta.id ?? doc!.id;
    const names = node
      ? this.policyAppNames(appId)
      : [appId, ...(doc?.aliases ?? []).filter((a): a is string => typeof a === "string")];
    const { own, groups } = appPolicyKeys(names, this.wsr.ws.config);
    const appMeta = node?.meta as unknown as Record<string, unknown> | undefined;
    const aliases = Array.isArray(appMeta?.aliases)
      ? appMeta.aliases.filter((a): a is string => typeof a === "string")
      : doc?.aliases;
    return {
      app: {
        id: appId,
        title: node?.meta.title ?? doc?.title,
        repo: (typeof appMeta?.repo === "string" && appMeta.repo) || doc?.repo,
        aliases,
        file: doc?.file,
      },
      own,
      groups,
      workspace_default: workspaceDefaultPolicy(this.wsr.ws.config),
      effective: foldPolicy(
        { apps: [appId], domains: node?.meta.domains, cross_cutting: false },
        this.wsr.ws.config,
        (id) => this.policyAppNames(id),
      ),
    };
  }

  // ---- delegation policy writes (TE-0802) ---------------------------------

  /**
   * TE-0802: resolve a policy target to the workspace.yaml entries it
   * writes. An App target answers every `app_policies` key naming it
   * (id or alias — the same set `appPolicyKeys` reports); `group:<name>`
   * and `#<domain>`/bare-domain resolve to their declared key. A bare
   * name tries App first, then a declared domain. `entries` are the
   * existing yaml keys; `createKey` is the key a `set` adds when nothing
   * names the target yet.
   */
  private policyTarget(target: string): PolicyTargetRef {
    const t = target.trim();
    const cfg = this.wsr.ws.config;
    const appPolicies = cfg.app_policies ?? {};

    if (t.toLowerCase().startsWith("group:")) {
      const raw = t.slice(t.indexOf(":") + 1).trim();
      const want = raw.toLowerCase();
      const declared = Object.keys(cfg.app_groups ?? {}).find(
        (g) => g.trim().toLowerCase() === want,
      );
      const wantKey = `group:${raw}`.toLowerCase();
      const entries = Object.entries(appPolicies)
        .filter(([k]) => k.trim().toLowerCase() === wantKey)
        .map(([key, policy]) => ({ key, policy }));
      // a group policy only folds while app_groups declares the group —
      // a stale key may still be edited, a new one needs the declaration
      if (!declared && !entries.length) {
        const known = Object.keys(cfg.app_groups ?? {});
        throw new NotFoundError(
          `no app group 'group:${raw}'` +
            (known.length
              ? ` — declared: ${known.map((g) => `group:${g}`).join(", ")}`
              : " — workspace.yaml declares no app_groups"),
        );
      }
      return {
        kind: "group",
        label: `group:${declared ?? raw}`,
        map: "app_policies",
        entries,
        createKey: `group:${declared ?? raw}`,
        apps: [...(cfg.app_groups?.[declared ?? raw] ?? [])],
      };
    }

    // domain_policies keys fold against the items' domain tags by
    // normalizeDomain — a declared `domains:` entry only lends its
    // written casing to a new key, it is not required for the policy
    // to reach items. A bare name (no `#`) must already be a declared
    // domain or carry a policy — otherwise it is a mistyped App.
    const domainTarget = (name: string, bare: boolean): PolicyTargetRef => {
      const want = normalizeDomain(name);
      if (!want) {
        throw new ValidationError(`bad domain name '${name}'`);
      }
      const declared = Object.keys(cfg.domains ?? {}).find(
        (d) => normalizeDomain(d) === want,
      );
      const existing = Object.keys(cfg.domain_policies ?? {}).find(
        (k) => normalizeDomain(k) === want,
      );
      const entries = Object.entries(cfg.domain_policies ?? {})
        .filter(([k]) => normalizeDomain(k) === want)
        .map(([key, policy]) => ({ key, policy }));
      if (bare && !declared && !entries.length) {
        const known = Object.keys(cfg.domains ?? {});
        throw new NotFoundError(
          `no app or domain '${name}'` +
            (known.length
              ? ` — domains: ${known.map((d) => `#${d}`).join(", ")}`
              : " — no declared domains"),
        );
      }
      return {
        kind: "domain",
        label: `#${declared ?? existing ?? want}`,
        map: "domain_policies",
        entries,
        createKey: declared ?? existing ?? want,
        apps: [],
      };
    };

    if (t.startsWith("#")) return domainTarget(t.slice(1), false);

    // App target — every apps-pack app node whose declared keys (id,
    // repo, aliases) answer the name, case-insensitively like every
    // other name in the file. A bare name that is no App falls through
    // to a declared domain.
    const want = t.toLowerCase();
    const seen = new Set<string>();
    const matches: IndexedItem[] = [];
    for (const it of [...this.index.items.values(), ...this.index.duplicateNodes]) {
      if ((it.pack ?? this.index.pack) !== APPS_PACK || it.meta.type !== "app") continue;
      if (seen.has(it.meta.id)) continue;
      const pack = this.index.packOf(it);
      if (!pack) continue;
      if (keyValues(pack, it.meta).some((k) => k.trim().toLowerCase() === want)) {
        seen.add(it.meta.id);
        matches.push(it);
      }
    }
    if (matches.length > 1) {
      throw new ValidationError(
        `'${target}' matches ${matches.length} Apps (${matches.map((m) => m.meta.id).join(", ")}) — use the App id`,
      );
    }
    if (matches.length === 1) {
      const appId = matches[0].meta.id;
      const { own } = appPolicyKeys(this.policyAppNames(appId), cfg);
      return {
        kind: "app",
        label: appId,
        map: "app_policies",
        entries: own.map((e) => ({ key: e.key, policy: e.policy })),
        createKey: appId,
        apps: [appId],
      };
    }
    return domainTarget(t, true);
  }

  /** The set fields normalized — null marks an optional field's removal. */
  private policyFieldsInput(
    fields: Record<string, unknown>,
  ): Partial<Record<PolicyFieldName, string | null>> {
    const out: Partial<Record<PolicyFieldName, string | null>> = {};
    for (const [k, v] of Object.entries(fields ?? {})) {
      const key = k.trim().toLowerCase() as PolicyFieldName;
      if (!POLICY_FIELD_NAMES.includes(key)) {
        throw new ValidationError(
          `policy set: unknown field '${k}' — ${POLICY_FIELD_NAMES.join(", ")}`,
        );
      }
      if (v === null || v === undefined || String(v).trim() === "") {
        if (key === "autonomy") {
          throw new ValidationError(
            "policy set: autonomy cannot be unset — te policy clear removes the whole entry",
          );
        }
        out[key] = null;
        continue;
      }
      // enum values match case-insensitively and store the canonical
      // spelling — a case conversion fixes wrong case, never a refusal
      const s = String(v).trim();
      const canon = <T extends string>(list: readonly T[], value: string): T | undefined =>
        list.find((x) => x.toLowerCase() === value.toLowerCase());
      if (key === "autonomy") {
        const hit = canon(AUTONOMY_LEVELS, s);
        if (!hit) {
          throw new ValidationError(
            `policy set: autonomy '${s}' — one of ${AUTONOMY_LEVELS.join(", ")}`,
          );
        }
        out[key] = hit;
        continue;
      }
      if (key === POLICY_REVIEW_FIELD) {
        const hit = canon(REVIEW_DEPTHS, s);
        if (!hit) {
          throw new ValidationError(
            `policy set: ${POLICY_REVIEW_FIELD} '${s}' — one of ${REVIEW_DEPTHS.join(", ")}`,
          );
        }
        out[key] = hit;
        continue;
      }
      if (key === "min_tier" && TIERS.length > 0) {
        const hit = canon(TIERS, s);
        if (!hit) {
          throw new ValidationError(
            `policy set: min_tier '${s}' — one of ${TIERS.join(", ")}`,
          );
        }
        out[key] = hit;
        continue;
      }
      out[key] = s;
    }
    return out;
  }

  /** Merge the input into one stored policy — null deletes an optional field. */
  private policyMerge(
    current: Policy | undefined,
    input: Partial<Record<PolicyFieldName, string | null>>,
    label: string,
  ): Policy {
    const merged = { ...(current ?? {}) } as Record<string, string>;
    for (const [f, v] of Object.entries(input) as [PolicyFieldName, string | null][]) {
      if (v === null) delete merged[f];
      else merged[f] = v;
    }
    if (merged.autonomy === undefined) {
      throw new ValidationError(
        current
          ? `policy set: ${label} — autonomy cannot be unset`
          : `policy set: ${label} — a new policy needs autonomy (${AUTONOMY_LEVELS.join(", ")})`,
      );
    }
    const parsed = Policy.safeParse(merged);
    if (!parsed.success) {
      throw new ValidationError(
        `policy set: ${label} — ${parsed.error.issues[0]?.message ?? "invalid policy"}`,
      );
    }
    return parsed.data;
  }

  /** TE-0802: the values a policy field accepts — the editors' option lists. */
  policyOptions() {
    return {
      autonomy: [...AUTONOMY_LEVELS],
      review: [...REVIEW_DEPTHS],
      min_tier: [...TIERS],
    };
  }

  /**
   * TE-0802: the human sets delegation-policy fields on an App, an
   * app_groups entry (`group:<name>`) or a declared domain (`#name`).
   * `fields` carries the new values — autonomy, min_tier, review; a
   * null/empty value removes an optional field. Every changed field
   * writes one D-record 'policy change: <target> <field> <old> → <new>'
   * with the human as decider, so `te why D-NNNN` shows who changed what
   * and when. Human-only at the route — an agent session is refused
   * before this runs.
   */
  async policySet(
    target: string,
    fields: Record<string, unknown>,
  ): Promise<PolicyChangeResult> {
    const t = this.policyTarget(target);
    const input = this.policyFieldsInput(fields);
    const writes: PolicyWrite[] = [];
    const bases = t.entries.length ? t.entries : [{ key: t.createKey!, policy: undefined }];
    for (const e of bases) {
      const merged = this.policyMerge(e.policy, input, t.label);
      const changes = POLICY_FIELD_NAMES.filter(
        (f) => e.policy?.[f] !== merged[f],
      ).map((f) => ({ field: f, old: e.policy?.[f], new: merged[f] }));
      if (changes.length) writes.push({ map: t.map, key: e.key, policy: merged, changes });
    }
    if (!writes.length) {
      return { target: t.label, kind: t.kind, keys: [], changes: [], decisions: [] };
    }
    return this.policyWrite(t, writes, "set");
  }

  /** TE-0802: the human removes a policy entry — every stored field records old → unset. */
  async policyClear(target: string): Promise<PolicyChangeResult> {
    const t = this.policyTarget(target);
    if (!t.entries.length) {
      throw new NotFoundError(`no policy for ${t.label} — nothing to clear`);
    }
    const writes: PolicyWrite[] = t.entries.map((e) => ({
      map: t.map,
      key: e.key,
      policy: undefined,
      changes: POLICY_FIELD_NAMES.filter((f) => e.policy?.[f] !== undefined).map((f) => ({
        field: f,
        old: e.policy![f],
        new: undefined,
      })),
    }));
    return this.policyWrite(t, writes, "clear");
  }

  /**
   * One queued plans write for a policy change: the workspace.yaml edit,
   * one D-record per changed field and one event, all in one commit. The
   * in-memory config the policy fold reads refreshes from the written
   * file; each D-record lands in index.decisions like a performed one.
   */
  private async policyWrite(
    t: PolicyTargetRef,
    writes: PolicyWrite[],
    verb: "set" | "clear",
  ): Promise<PolicyChangeResult> {
    const plansDir = this.wsr.ws.plansDir;
    const machine = this.wsr.store.machine;
    const now = this.clock.iso();
    const changes = writes.flatMap((w) => w.changes);
    const decisions: string[] = [];
    // a policy change has no item — the record's item is the workspace
    // sentinel (<prefix>-0000, never allocated) and processed marks it
    // settled at birth so the orphan inbox never lists it
    const itemRef = `${this.wsr.ws.config.prefix}-0000`;
    await this.store.enqueue(async () => {
      // one D-id pool for the whole change — built inside the queue so a
      // concurrent write's records count before the next id is picked
      const taken = new Set([
        ...this.index.decisions.keys(),
        ...(await remotePlanIds(plansDir)),
      ]);
      const alloc = () => {
        const id = allocateId("D", taken);
        taken.add(id);
        return id;
      };
      const abs = join(plansDir, "workspace.yaml");
      const doc = YAML.parseDocument(await readFile(abs, "utf8"));
      for (const w of writes) {
        if (w.policy === undefined) doc.deleteIn([w.map, w.key]);
        else doc.setIn([w.map, w.key], w.policy);
      }
      const mapNode = doc.get(writes[0].map);
      if (mapNode !== undefined && YAML.isMap(mapNode) && mapNode.items.length === 0) {
        doc.delete(writes[0].map);
      }
      const out = doc.toString();
      await writeFileAtomic(abs, out);
      this.wsr.store.onFileWrite?.(abs, out);
      const fresh = WorkspaceConfig.parse(YAML.parse(out) ?? {});
      this.wsr.ws.config.app_policies = fresh.app_policies;
      this.wsr.ws.config.domain_policies = fresh.domain_policies;
      const rels: string[] = [];
      for (const w of writes) {
        for (const c of w.changes) {
          const id = alloc();
          // the title names the yaml key written — an App target can
          // touch several keys (id and aliases), each gets its own record
          const title = `policy change: ${w.key} ${c.field} ${c.old ?? "unset"} → ${c.new ?? "unset"}`;
          const rel = join("decisions", `${id}.md`);
          const dpath = join(plansDir, rel);
          const text = policyDecisionFile({
            id,
            title,
            map: w.map,
            key: w.key,
            item: itemRef,
            machine,
            now,
            apps: t.apps,
          });
          await writeFileAtomic(dpath, text);
          this.wsr.store.onFileWrite?.(dpath, text);
          const d = parseMarkdown(text, DecisionMeta, dpath);
          this.index.decisions.set(id, { meta: d.meta, sections: d.sections, path: dpath });
          decisions.push(id);
          rels.push(rel);
        }
      }
      const ev = await this.store.logEvent({
        ts: now,
        actor: "human",
        action: "policy_change",
        note:
          `${verb} ${t.label} — ` +
          changes.map((c) => `${c.field} ${c.old ?? "unset"} → ${c.new ?? "unset"}`).join("; "),
        data: {
          target: t.label,
          kind: t.kind,
          verb,
          keys: writes.map((w) => w.key),
          decisions,
        },
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        ["workspace.yaml", ...rels, join("events", machine, eventFileName(ev.ts))],
        `te: policy ${verb} ${t.label} by human`,
      );
    });
    return {
      target: t.label,
      kind: t.kind,
      keys: writes.map((w) => w.key),
      changes,
      decisions,
    };
  }

  /**
   * TE-0767: union the resolved Apps' domains into the item's stored
   * domains — add only, never remove. Runs before writes that can change
   * the resolved set (approve and the auto-approve paths) so a refusal
   * leaves the item untouched; the index's resolved_apps is current for
   * the stored Touches. A no-op when nothing new resolves.
   */
  private async syncAppDomains(id: string): Promise<void> {
    const it = this.index.get(id);
    if (!it?.resolved_apps?.length) return;
    const missing = this.appDomainNames(it.resolved_apps).filter(
      (d) => !it.meta.domains.includes(d),
    );
    if (!missing.length) return;
    await this.store.setDomains(
      id,
      normalizeDomains([...it.meta.domains, ...missing]),
      this.daemonActor(),
    );
  }

  /**
   * TE-0764: the app_linked verdict approve_plan's when-condition reads —
   * the ops layer's half of the kernel check. Holds (dormant) when the
   * item's pack has no live App-link relation — no apps pack loaded — or
   * the item carries the cross-cutting mark. A container, and a feature
   * whose Apps derive from its delivery plans, holds when its derived
   * resolved_apps is not empty. A leaf holds when every Touches entry
   * that is not TBD resolves to exactly one App and at least one does;
   * a refusal carries the reason and the nearest App for the message.
   */
  appLinkCheck(it: IndexedItem): AppLinkVerdict {
    const pack = this.index.packOf(it) ?? PACK;
    const res = this.index.resolveFieldKeys(pack, TOUCHES_FIELD, it.meta.touches ?? []);
    if (res.dormant || it.cross_cutting !== undefined) return { holds: true };
    const nearest = () => {
      const apps = res.nodes.map((n) => {
        const m = n.meta as unknown as Record<string, unknown>;
        return {
          id: n.meta.id,
          repo: typeof m.repo === "string" ? m.repo : undefined,
          aliases: Array.isArray(m.aliases)
            ? m.aliases.filter((a): a is string => typeof a === "string")
            : undefined,
          domains: n.meta.domains,
        };
      });
      return rankApps(
        apps,
        {
          strong: `${it.meta.title}\n${it.meta.domains.join(" ")}`,
          lead: typeof it.meta.summary === "string" ? it.meta.summary : "",
          body: "",
        },
        { max: 1 },
      )[0];
    };
    // TE-0888: judge this item's own Touches before any derived container
    // rule — an epic never inherits an own App from a child for this gate.
    const ownership = this.touchOwnership(res);
    if (ownership.foreignOnly) {
      return {
        holds: false,
        foreignOnly: true,
        reason: foreignOnlyTouchesText(ownership.foreign),
        nearest: nearest(),
      };
    }
    if (isContainerType(it.meta.type) || it.meta.type === FEATURE_TYPE) {
      return it.resolved_apps?.length
        ? { holds: true }
        : { holds: false, reason: "no child resolves an App", nearest: nearest() };
    }
    const values = it.meta.touches ?? [];
    let resolved = false;
    for (const [i, raw] of values.entries()) {
      // the cross-cutting mark and the TBD placeholder are no key
      // candidates — every other entry must resolve to exactly one App
      if (!raw.trim() || raw.trim().toUpperCase() === "TBD" || crossCuttingMark(raw) !== undefined) {
        continue;
      }
      const r = res.results[i];
      if (r.candidate === undefined) {
        return {
          holds: false,
          reason: `Touches entry '${raw}' names no App`,
          nearest: nearest(),
        };
      }
      if (r.matches.length === 0) {
        return {
          holds: false,
          reason: `Touches prefix '${r.candidate}' matches no App`,
          nearest: nearest(),
        };
      }
      if (r.matches.length > 1) {
        return {
          holds: false,
          reason: `Touches prefix '${r.candidate}' matches ${r.matches.length} Apps`,
          nearest: nearest(),
        };
      }
      resolved = true;
    }
    if (resolved) return { holds: true };
    return {
      holds: false,
      reason: values.length ? "Touches is TBD" : "Touches is TBD or empty",
      nearest: nearest(),
    };
  }

  /** Repo name → local checkout dir, built once — the shared resolver (git resources, `repos:` globs, the root). */
  private repoDirs?: Map<string, string>;
  private repoDir(name: string): string | undefined {
    if (this.repoDirs === undefined) this.repoDirs = resolveRepoDirs(this.wsr.ws, this.home);
    return resolveRepoDir(this.wsr.ws, name, this.repoDirs, this.home);
  }

  /**
   * GF3: `graphify affected` seeds → the repo-relative files the graph says
   * a change reaches. [] when the repo has no graph or graphify is absent —
   * callers treat the answer as a hint, never a gate. `findGraphify` is
   * checked once by the caller so a missing binary costs one PATH scan.
   */
  private async graphifyImpacted(repoName: string, seeds: string[]): Promise<string[]> {
    const uniq = [...new Set(seeds.filter(Boolean))].slice(0, 40);
    if (!uniq.length) return [];
    const dir = this.repoDir(repoName);
    if (!dir || !hasGraph(dir)) return [];
    const files = new Set<string>();
    for (const seed of uniq) {
      const r = await graphifyLookup(dir, ["affected", seed], { timeoutMs: 20_000 });
      if (!r.available) break; // binary vanished mid-run — keep what we have
      for (const row of r.rows) {
        const f = normGraphPath(row.file, dir);
        if (f) files.add(f);
      }
    }
    return [...files];
  }

  /**
   * GF3 propose hint: for each draft's Touches in a graphed repo, the files
   * `graphify affected` reaches that the Touches do not name — one line per
   * item, at most 10 files. Runs after ids are final so lines name them.
   */
  private async graphifyProposeHints(
    drafts: Array<{ touches?: string[] }>,
    ids: string[],
  ): Promise<string[]> {
    if (!(await findGraphify())) return [];
    const lines: string[] = [];
    for (const [i, id] of ids.entries()) {
      const d = drafts[i];
      if (!d?.touches?.length) continue;
      const byRepo = new Map<string, Touch[]>();
      for (const t of parseTouches(`touches: ${d.touches.join("; ")}`)) {
        if (!t.repo) continue;
        byRepo.set(t.repo, [...(byRepo.get(t.repo) ?? []), t]);
      }
      const hits: string[] = [];
      for (const [repo, touches] of byRepo) {
        const dir = this.repoDir(repo);
        if (!dir || !hasGraph(dir)) continue;
        const seeds: string[] = [];
        for (const t of touches) {
          seeds.push(...(await expandTouchSeeds(dir, t.path, 25)));
        }
        const impacted = await this.graphifyImpacted(repo, seeds);
        hits.push(...impactedOutsideScope(impacted, repo, touches, dir));
        if (hits.length >= 10) break;
      }
      if (hits.length) {
        const uniq = [...new Set(hits)].sort().slice(0, 10);
        lines.push(
          `${id}: graphify affected reaches files outside Touches — ${uniq.join(", ")}` +
            (uniq.length >= 10 ? " (+more)" : ""),
        );
      }
    }
    return lines;
  }

  /**
   * GF3 submit check: `graphify affected` on the symbols the submitted
   * commits' diffs change, filtered to files outside Touches and
   * extra_touches. Returns the one warning line's payload (the file list),
   * or undefined — no graph, no commits, or nothing outside scope.
   */
  private async graphifySubmitImpact(
    it: IndexedItem,
    commits: string[] | undefined,
    extraTouches: string[],
  ): Promise<string | undefined> {
    if (!commits?.length || !(await findGraphify())) return undefined;
    const byRepo = new Map<string, string[]>();
    for (const c of commits) {
      const m = /^(.*)@([0-9a-fA-F]{7,40})\b/.exec(c.trim());
      if (!m) continue;
      const repo = m[1];
      const sha = m[2].toLowerCase();
      byRepo.set(repo, [...(byRepo.get(repo) ?? []), sha]);
    }
    if (!byRepo.size) return undefined;
    const allowed = [
      ...(await this.touchesOf(it)),
      ...parseTouches(`touches: ${extraTouches.join("; ")}`),
    ];
    const hits: string[] = [];
    for (const [repo, shas] of byRepo) {
      const dir = this.repoDir(repo);
      if (!dir || !(await isRepo(dir)) || !hasGraph(dir)) continue;
      const seeds: string[] = [];
      for (const sha of [...new Set(shas)]) {
        const patch = await git(dir, ["diff-tree", "-p", "-r", "--root", sha], {
          timeoutMs: 20_000,
        }).catch(() => "");
        for (const [file, symbols] of changedFileSymbols(patch)) {
          if (symbols.length) {
            for (const s of symbols.slice(0, 8)) seeds.push(`${file}::${s}`);
          } else {
            seeds.push(file);
          }
        }
      }
      const impacted = await this.graphifyImpacted(repo, seeds);
      hits.push(...impactedOutsideScope(impacted, repo, allowed, dir));
    }
    const uniq = [...new Set(hits)].sort().slice(0, 10);
    if (!uniq.length) return undefined;
    return `files outside Touches may be affected — ${uniq.join(", ")}` +
      (uniq.length >= 10 ? " (+more)" : "");
  }

  /** A repo named in Touches as a merge-scan target, when its checkout exists here. */
  private async mergeRepoSpec(name: string): Promise<MergeRepoSpec | undefined> {
    const repo = this.repoDir(name);
    if (!repo || !(await isRepo(repo))) return undefined;
    const res = this.wsr.ws.resources.get(name);
    // worktree:false resources are edited on their base checkout by design;
    // accept must not invent a missing branch requirement for them.
    if (res?.config.kind === "git" && res.config.worktree === false) return undefined;
    return {
      resource: name,
      repo,
      ...(res?.config.kind === "git" ? { base: res.config.base ?? "main" } : {}),
    };
  }

  /** Repos an item names through Touches or target locks — the scope accept may scan. */
  private async mergeRepoNames(it: IndexedItem): Promise<string[]> {
    const names = new Set((await this.touchesOf(it)).map((t) => t.repo).filter(Boolean));
    for (const target of it.meta.targets ?? []) {
      try {
        names.add(parseTargetRef(target).resource);
      } catch {
        /* an invalid target is a validation finding, not a merge-scan blocker */
      }
    }
    return [...names];
  }

  /** The plain repos an item's Touches/targets let accept scan for a `te/<ID>` branch. */
  private async mergeRepoSpecs(it: IndexedItem): Promise<MergeRepoSpec[]> {
    const out: MergeRepoSpec[] = [];
    for (const name of await this.mergeRepoNames(it)) {
      const spec = await this.mergeRepoSpec(name);
      if (spec) out.push(spec);
    }
    return out;
  }

  /** True when one Evidence commit is already contained in its repo's base branch. */
  private async evidenceMergedInBase(
    it: IndexedItem,
    scanned: Array<{ resource: string; repo: string; base: string }>,
  ): Promise<boolean> {
    for (const c of evidenceCommits(it)) {
      const spec = scanned.find((s) => s.resource === c.repo);
      if (!spec) continue;
      for (const sha of c.shas) {
        const merged = await git(spec.repo, ["merge-base", "--is-ancestor", sha, spec.base]).then(
          () => true,
          () => false,
        );
        if (merged) return true;
      }
    }
    return false;
  }

  /** Done items whose work branches still have commits outside their base branch. */
  private async doneBranchFindings(): Promise<Finding[]> {
    const done = [...this.index.items.values()].filter((i) => i.meta.status === DONE_STATUS);
    if (!done.length) return [];
    // Scan every known checkout, not only repos named in item text: the branch
    // name carries the item id, and a missing Touches line must not hide work.
    if (this.repoDirs === undefined) this.repoDirs = resolveRepoDirs(this.wsr.ws, this.home);
    const specs: MergeRepoSpec[] = [];
    for (const [name, repo] of this.repoDirs) {
      const res = this.wsr.ws.resources.get(name);
      if (res?.config.kind === "git" && res.config.worktree === false) continue;
      specs.push({
        resource: name,
        repo,
        ...(res?.config.kind === "git" ? { base: res.config.base ?? "main" } : {}),
      });
    }
    if (!specs.length) return [];
    const doneIds = new Set(done.map((i) => i.meta.id));
    const rows = await unmergedItemBranches(specs);
    return rows
      .filter((r) => doneIds.has(r.item))
      .map((r) => ({
        severity: "error" as const,
        kind: "claim_on_done" as const,
        item: r.item,
        path: this.index.get(r.item)?.path,
        message: `${r.item}: done, branch not merged — ${r.branch} in ${r.resource} has commits not on ${r.base}`,
        fix: `merge ${r.branch} into ${r.base}, or reopen ${r.item}`,
      }));
  }

  private commitFileCache = new Map<string, Promise<string[]>>();
  private commitFiles(repo: string, sha: string): Promise<string[]> {
    const key = `${repo}@${sha}`;
    let p = this.commitFileCache.get(key);
    if (!p) {
      p = gitCommitFiles(repo, sha);
      this.commitFileCache.set(key, p);
    }
    return p;
  }

  /** The item with its archived stream records merged back at their original positions (TE-0434). */
  private itemWithArchive(it: IndexedItem): IndexedItem {
    return itemSectionsWithArchive(this.wsr.ws.plansDir, it.meta.id, it, this.index.packOf(it));
  }

  /**
   * GL-0353: the last finished items that changed `path` — a Touches glob
   * covers it, or one of the item's Evidence commits touched it when the
   * repo is on this machine. Newest first, `limit` rows (default 5).
   */
  async history(q: HistoryQuery): Promise<HistoryRow[]> {
    const query: HistoryQuery = { ...q, path: normPath(q.path) };
    const rows: HistoryRow[] = [];
    for (const it of this.index.items.values()) {
      if (it.meta.status !== DONE_STATUS) continue;
      const readItem = this.itemWithArchive(it);
      let hit = (await this.touchesOf(it)).some((t) => touchMatches(t, query));
      if (!hit) {
        for (const c of evidenceCommits(readItem)) {
          if (query.repo !== undefined && c.repo !== query.repo) continue;
          const dir = this.repoDir(c.repo);
          if (!dir) continue;
          for (const sha of c.shas) {
            if (fileMatches(await this.commitFiles(dir, sha), query.path)) {
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
      }
      if (hit) rows.push(historyRow(readItem));
    }
    rows.sort((a, b) => b.date.localeCompare(a.date) || compareIds(b.id, a.id));
    return rows.slice(0, q.limit ?? 5);
  }

  /**
   * `why <id> [field|record]` (TE-0407): who wrote a stored value, when
   * and on what basis. The answer joins the event log and the Record
   * contract — a status shows the last event that set it, a record shows
   * its actor/at/basis and its supersede chain (newest first, oldest
   * last); the basis chain runs at most three steps. `id` is an item id,
   * a `#domain` (the lesson stream) or a `D-NNNN` (a decision); `what` is
   * `status` (default), a field name, or a record ref
   * (`log[:n]`, `evidence[:n]`, `review[:n]`, `handoff[:n]`, `decision[:x]`,
   * `lesson[:dom][:n]`, `verify`). Pre-contract values answer
   * `basis unknown` — never a refusal.
   */
  async why(id: string, what?: string): Promise<{ lines: string[] }> {
    const ref = id.trim();
    const plansDir = this.wsr.ws.plansDir;
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const events = (await readAllEvents(join(plansDir, "events"))).events;
    const itemById = (x: string) => this.index.get(x);
    const verifyOf = (x: string) => {
      const i = this.index.get(x);
      return i ? this.verifyOf(i) : [];
    };
    // the item's own decisions — or the one a `D-NNNN` id names
    let it: IndexedItem | undefined;
    let decision: KernelRecord[] = [];
    if (ref.startsWith("#") || /^d-\d+$/i.test(ref)) {
      if (/^d-\d+$/i.test(ref)) {
        const d = this.index.decisions.get(ref.toUpperCase());
        if (!d) throw new NotFoundError(`no decision ${ref.toUpperCase()}`);
        decision = [recordOfDecision(d)];
      }
    } else {
      it = this.item(ref);
      decision = [...this.index.decisions.values()]
        .filter((d) => {
          try {
            return parseItemRef(d.meta.item).id === it!.meta.id;
          } catch {
            return false;
          }
        })
        .map((d) => recordOfDecision(d));
    }
    // every known domain's lesson stream, tagged — `why #dom lesson` and
    // `why <id> lesson` read them; a lesson's `item:` basis resolves too
    const lessons: { domain: string; rec: KernelRecord }[] = [];
    for (const d of await this.knownDomains()) {
      for (const rec of await lessonRecords(plansDir, d)) lessons.push({ domain: d, rec });
    }
    const view: WhyView = {
      ...(it ? { item: it, pack: this.index.packOf(it) } : {}),
      events,
      records: it
        ? sectionRecords(this.itemWithArchive(it).sections, it.meta.id, this.index.packOf(it))
        : [],
      decisions: decision,
      lessons,
      verifyOf,
      itemById,
    };
    return { lines: whyLines(view, ref.startsWith("#") ? ref : (it?.meta.id ?? ref), what) };
  }

  /** mtime-cached source text per file — deep search re-reads only what changed (GL-0354). */
  private searchFileCache = new Map<string, { mtimeMs: number; text: string }>();

  /** An item's searchable text: managed sections plus the overlay task file.
   *  A discussion gives its whole distilled layer — that is what makes a
   *  saved chat findable again (TE-0158). */
  private searchTextOf(it: IndexedItem): string {
    const readItem = this.itemWithArchive(it);
    const parts = [
      it.meta.title,
      ...readItem.sections
        .filter((s) =>
          it.meta.type === DISCUSSION_TYPE
            ? true
            : /^(summary|notes|thoughts|for the human|walkthrough|evidence|review|simple)$/i.test(s.heading),
        )
        .map((s) =>
          s.body
            .split("\n")
            .filter((line) => !isArchivePointerLine(line))
            .map(stripTrailer)
            .join("\n"),
        ),
    ];
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      const file = join(this.wsr.ws.root, it.meta.source);
      try {
        const mtimeMs = statSync(file).mtimeMs;
        const cached = this.searchFileCache.get(file);
        let text: string;
        if (cached?.mtimeMs === mtimeMs) text = cached.text;
        else {
          text = readFileSync(file, "utf8");
          this.searchFileCache.set(file, { mtimeMs, text });
        }
        parts.push(text);
      } catch {
        /* missing source — the overlay finding reports it */
      }
    }
    return parts.join("\n");
  }

  /**
   * TE-0843 / E1-04: the searchable docs of one unarchived pack document
   * node — a node doc (the preamble, plus the stored fields when the
   * document has no `## ` sections) and one doc per section carrying its
   * heading. Every section is user data: no heading filter.
   */
  private documentSearchDocs(it: IndexedItem): SearchDoc[] {
    const clean = (body: string) =>
      body
        .split("\n")
        .filter((line) => !isArchivePointerLine(line))
        .map(stripTrailer)
        .join("\n");
    const base = {
      kind: "item" as const,
      id: it.meta.id,
      title: metaTitleText(it.meta),
      domains: it.meta.domains,
      date: historyRow(this.itemWithArchive(it)).date,
    };
    const docs: SearchDoc[] = [
      {
        ...base,
        text: [
          clean(it.preamble ?? ""),
          it.sections.length === 0 ? this.documentFieldText(it) : "",
        ]
          .filter((t) => t.trim())
          .join("\n"),
      },
    ];
    for (const s of it.sections) {
      docs.push({ ...base, text: clean(s.body), section: s.heading });
    }
    return docs;
  }

  /** The stored frontmatter/collection fields as `key: value` lines — the
   *  searchable text of a document node that has no `## ` sections. */
  private documentFieldText(it: IndexedItem): string {
    const meta = it.meta as unknown as Record<string, unknown>;
    return [...(it.stored_fields ?? [])]
      .filter((k) => meta[k] !== undefined)
      .sort()
      .map((k) => `${k}: ${typeof meta[k] === "string" ? meta[k] : JSON.stringify(meta[k])}`)
      .join("\n");
  }

  /**
   * TE-0843: a document node's per-section docs would each match a
   * title-only query — keep a section hit only when a query word occurs
   * in its body, and keep the node doc only when no section did. Every
   * other hit passes through untouched, order preserved.
   */
  private documentSearchHits(matches: SearchMatch[], text: string, limit: number): SearchHit[] {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    const groups = new Map<string, SearchMatch[]>();
    for (const m of matches) {
      const key = `${m.hit.kind}:${m.hit.id}`;
      const g = groups.get(key);
      if (g) g.push(m);
      else groups.set(key, [m]);
    }
    const bodyHit = (m: SearchMatch) =>
      m.doc.section !== undefined &&
      words.some((w) => m.doc.text.toLowerCase().includes(w));
    const out: SearchHit[] = [];
    for (const m of matches) {
      const g = groups.get(`${m.hit.kind}:${m.hit.id}`)!;
      if (g.length === 1) {
        out.push(m.hit);
        continue;
      }
      if (m.doc.section !== undefined) {
        if (bodyHit(m)) out.push(m.hit);
      } else if (!g.some(bodyHit)) {
        out.push(m.hit);
      }
    }
    return out.slice(0, limit);
  }

  /**
   * GL-0354: deep search over finished items (summary/what/how/walkthrough/
   * notes), decisions and lessons — every query word must hit, ranked by
   * match count, one ≤30-word snippet per hit. In memory, no database.
   */
  /** A discussion's raw transcript on disk (TE-0158): the overlay sidecar
   *  `<source>.transcript.md` or the `.artifacts/` file capture wrote.
   *  TE-0697: a document node's sidecar sits beside its doc —
   *  `conversations/x.conversation.md` → `conversations/x.conversation.transcript.md`. */
  private transcriptFileOf(it: IndexedItem): string | undefined {
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      const p = join(this.wsr.ws.root, it.meta.source.replace(/\.md$/i, ".transcript.md"));
      if (existsSync(p)) return p;
    }
    const art = it.artifacts.find((a) => a.path.endsWith(".transcript.md"));
    if (art) {
      const p = isAbsolute(art.path)
        ? art.path
        : join(this.wsr.ws.root, ".artifacts", art.path);
      if (existsSync(p)) return p;
    }
    if (it.path.toLowerCase().endsWith(".md")) {
      const p = join(this.wsr.ws.plansDir, it.path.replace(/\.md$/i, ".transcript.md"));
      if (existsSync(p)) return p;
    }
    return undefined;
  }

  /**
   * `brief <id> more=transcript page=N` (TE-0158): the discussion's raw
   * transcript in pages of ~200 lines. Pages clamp to [1, pages].
   */
  discussionTranscript(id: string, page = 1) {
    const it = this.item(id);
    const file = this.transcriptFileOf(it);
    if (!file) {
      // TE-0697: a transcript-bearing document node (a conversation) pages
      // the same way — the type check only gates ids with no transcript
      if (it.meta.type !== DISCUSSION_TYPE) {
        throw new ValidationError(
          `brief more=transcript: ${id} is a ${it.meta.type}, not a discussion`,
        );
      }
      throw new NotFoundError(`${id}: no transcript saved yet`);
    }
    // transcripts saved before the speaker-line rule (pasted `**name:**`
    // chats) read back in the canonical ## turn format — the files stay
    // as they were
    const lines = normalizeSpeakerLines(readFileSync(file, "utf8")).split("\n");
    const pages = Math.max(1, Math.ceil(lines.length / TRANSCRIPT_PAGE_LINES));
    const p = Math.min(Math.max(1, page), pages);
    // every `## ` turn header over the whole file — the reader's jump dots
    // cover all pages, not only the one shown (a ## inside a fence is code)
    const turns: Array<{ line: number; page: number; head: string }> = [];
    let fence: string | null = null;
    lines.forEach((l, i) => {
      const f = /^(```|~~~)/.exec(l.trim());
      if (f) {
        if (fence === null) fence = f[1];
        else if (l.trim().startsWith(fence)) fence = null;
        return;
      }
      if (fence) return;
      // only real turn heads count — "## Section" lines inside a body are
      // content (dumps carry task files, docs, reports)
      const m = /^##\s+((?:user|assistant|human)\b.*)$/i.exec(l);
      if (m) turns.push({ line: i, page: Math.floor(i / TRANSCRIPT_PAGE_LINES) + 1, head: m[1] });
    });
    return {
      path: relative(this.wsr.ws.root, file).split(sep).join("/"),
      page: p,
      pages,
      total: lines.length,
      start: (p - 1) * TRANSCRIPT_PAGE_LINES,
      turns,
      text: lines.slice((p - 1) * TRANSCRIPT_PAGE_LINES, p * TRANSCRIPT_PAGE_LINES).join("\n"),
    };
  }

  async search(q: {
    text: string;
    domain?: string;
    limit?: number;
    in?: string;
    /** TE-0793: the asking session — its focus filters the item corpus; scope=all widens */
    session?: Session;
    scope?: string;
  } & FolderFilter): Promise<SearchHit[]> {
    const docs: SearchDoc[] = [];
    const folders = this.folderSelector(q);
    const focusApps = this.focusAppIdSet(q.session, q.scope);
    if (q.in === "transcript") {
      // TE-0158: `in: transcript` searches only the raw transcripts —
      // a word that lives only there is found here, not in the default corpus
      for (const it of this.index.items.values()) {
        if (!this.folderMatches(it, folders)) continue;
        if (!this.focusMatch(it, focusApps)) continue;
        const file = this.transcriptFileOf(it);
        if (!file) continue;
        docs.push({
          kind: "transcript",
          id: it.meta.id,
          title: metaTitleText(it.meta),
          domains: it.meta.domains,
          date: it.meta.updated ?? "",
          text: readFileSync(file, "utf8"),
        });
      }
      return searchDocs(docs, q.text, { domain: q.domain, limit: q.limit ?? 10 });
    }
    for (const it of this.index.items.values()) {
      if (!this.folderMatches(it, folders)) continue;
      if (!this.focusMatch(it, focusApps)) continue;
      // discussions enter the corpus at any status — the distilled layer is
      // what makes a saved chat findable again (TE-0158)
      if (it.meta.type === DISCUSSION_TYPE) {
        docs.push({
          kind: DISCUSSION_TYPE as SearchDoc["kind"],
          id: it.meta.id,
          title: metaTitleText(it.meta),
          domains: it.meta.domains,
          date: historyRow(this.itemWithArchive(it)).date,
          text: this.searchTextOf(it),
        });
        continue;
      }
      // TE-0843 / E1-04: an unarchived pack document node is a reference,
      // not work — its sections are searchable at any lifecycle status.
      // Ordinary unfinished tasks stay out.
      if (it.stored_fields !== undefined) {
        if (!it.meta.archived) docs.push(...this.documentSearchDocs(it));
        continue;
      }
      if (!isTerminal(it.meta.status)) continue;
      docs.push({
        kind: "item",
        id: it.meta.id,
        title: metaTitleText(it.meta),
        domains: it.meta.domains,
        date: historyRow(this.itemWithArchive(it)).date,
        text: this.searchTextOf(it),
      });
    }
    // Decisions and lessons are not folder-filed item nodes. A folder
    // selector therefore narrows the corpus to the filed items themselves.
    if (!folders.active) {
      for (const d of this.index.decisions.values()) {
        let domains: string[] = [];
        try {
          domains = this.index.get(parseItemRef(d.meta.item).id)?.meta.domains ?? [];
        } catch {
          /* a decision naming an item this workspace doesn't have */
        }
        docs.push({
          kind: "decision",
          id: d.meta.id,
          title: d.meta.title,
          domains,
          date: d.meta.created ?? "",
          text: [d.meta.title, ...d.sections.map((s) => s.body)].join("\n"),
        });
      }
      try {
        for (const f of readdirSync(join(this.wsr.ws.plansDir, "lessons")).filter((f) =>
          f.endsWith(".md"),
        )) {
          const domain = f.slice(0, -3);
          docs.push({
            kind: "lesson",
            id: `#${domain}`,
            title: `lessons for #${domain}`,
            domains: [domain],
            date: "",
            text: readFileSync(join(this.wsr.ws.plansDir, "lessons", f), "utf8"),
          });
        }
      } catch {
        /* no lessons dir yet */
      }
    }
    // unbounded match pass — documentSearchHits drops title-only section
    // duplicates, so the limit applies after the filter, not inside
    const matches = searchDocsMatched(docs, q.text, { domain: q.domain, limit: docs.length });
    return this.documentSearchHits(matches, q.text, q.limit ?? 10);
  }

  /**
   * An item's `## Checks` (GL-0348): the overlay task file for overlay
   * items, the item file otherwise, plus the checks landing on the item
   * through the index's inherited projections (TE-0396 / K-f). A
   * section that does not parse comes back as `error` — a finding,
   * never a broken index.
   */
  private async checksOf(it: IndexedItem): Promise<{ checks: BriefCheck[]; error?: string }> {
    const base = await this.fileChecksOf(it);
    // TE-0608 / RL4: the checks the item's matched rules enforce sit
    // beside its own and the inherited ones — same verify/submit path.
    const ruleChecks = await this.ruleChecksOf(it, new Set(base.checks.map((c) => c.name)));
    return { ...base, checks: [...base.checks, ...ruleChecks] };
  }

  /** The item's file-carried checks — its own `## Checks` plus inherited projections (K-f). */
  private async fileChecksOf(it: IndexedItem): Promise<{ checks: BriefCheck[]; error?: string }> {
    const inherited = this.inheritedChecksOf(it);
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      const found = await resolveSource(this.wsr.ws.root, it.meta.id, it.meta.source);
      if (!found) return { checks: inherited };
      try {
        return { checks: [...parseChecks(sectionBody(found.text, "Checks")), ...inherited] };
      } catch (e) {
        return { checks: inherited, error: e instanceof Error ? e.message : String(e) };
      }
    }
    return { checks: [...(it.checks ?? []), ...inherited] };
  }

  /**
   * TE-0608 / RL4: the checks the item's matched rules enforce — one per
   * rule × repo the rule's `repos` axis selects among the item's
   * Touches. `taken` holds the file checks' names so a rule check never
   * shadows one; a collision suffixes the rule id instead.
   */
  private async ruleChecksOf(it: IndexedItem, taken: Set<string>): Promise<BriefCheck[]> {
    const rows = (await this.ruleRows()).filter((r) => r.check !== undefined);
    if (!rows.length) return [];
    const target = await this.ruleScopeTarget(it);
    return expandRuleChecks(rows, target, this.wsr.ws.config.rule_checks, taken);
  }

  /** The sync twin of ruleChecksOf — the verify badge path cannot await (RL4). */
  private ruleChecksSyncOf(it: IndexedItem, taken: Set<string>): BriefCheck[] {
    const rows = this.ruleRowsSync().filter((r) => r.check !== undefined);
    if (!rows.length) return [];
    return expandRuleChecks(
      rows,
      this.ruleScopeTargetSync(it),
      this.wsr.ws.config.rule_checks,
      taken,
    );
  }

  /**
   * The checks landing on an item through the index's inherited
   * projections (TE-0396 / K-f): each object-shaped projected field is
   * one check — its name carries the source id so the verify result
   * names the node it came from, `inherited_from`/`inherited_title`
   * give display consumers the source node.
   */
  private inheritedChecksOf(it: IndexedItem): BriefCheck[] {
    const out: BriefCheck[] = [];
    for (const proj of it.inherited ?? []) {
      for (const [fname, v] of Object.entries(proj.fields)) {
        if (!isCheckObject(v)) continue;
        const name = `${proj.source}: ${typeof v.name === "string" && v.name ? v.name : fname}`;
        out.push({
          ...(v as Check),
          name,
          inherited_from: proj.source,
          inherited_title: this.index.get(proj.source)?.meta.title,
        });
      }
    }
    return out;
  }

  /**
   * The checks an `exempts` edge keeps off the item (TE-0396 / K-f) —
   * one row per waived projection for brief and `te verify` to show as
   * waived; the reason rides the stored edge object.
   */
  private waivedChecksOf(it: IndexedItem): WaivedCheck[] {
    const out: WaivedCheck[] = [];
    for (const proj of it.exempted ?? []) {
      for (const [fname, v] of Object.entries(proj.fields)) {
        if (!isCheckObject(v)) continue;
        const edge = proj.edge;
        const reason =
          edge !== null && typeof edge === "object" && typeof (edge as { reason?: unknown }).reason === "string"
            ? (edge as { reason: string }).reason
            : undefined;
        out.push({
          name: `${proj.source}: ${typeof v.name === "string" && v.name ? v.name : fname}`,
          source: proj.source,
          title: this.index.get(proj.source)?.meta.title,
          reason,
        });
      }
    }
    return out;
  }

  /**
   * The review questions landing on an item through the index's inherited
   * projections (TE-0397 / K-f): each projected `review_question` string
   * is one question a review must answer — `source` names the projecting
   * node so the reviewer's `answers` key by it.
   */
  private inheritedQuestionsOf(it: IndexedItem): { source: string; title?: string; question: string }[] {
    const out: { source: string; title?: string; question: string }[] = [];
    for (const proj of it.inherited ?? []) {
      const q = proj.fields.review_question;
      if (typeof q === "string" && q.trim()) {
        out.push({ source: proj.source, title: this.index.get(proj.source)?.meta.title, question: q });
      }
    }
    return out;
  }

  /**
   * The stored `te verify` results of an item (GL-0358) — `verify/<ID>.yaml`
   * in the plans repo, cached by mtime.
   */
  verifyOf(it: IndexedItem): VerifyResult[] {
    const file = join(this.wsr.ws.plansDir, "verify", `${it.meta.id}.yaml`);
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      return [];
    }
    const cached = verifyFileCache.get(file);
    if (cached?.mtimeMs === mtimeMs) return cached.file.results;
    try {
      const parsed = VerifyFile.parse(YAML.parse(readFileSync(file, "utf8")));
      verifyFileCache.set(file, { mtimeMs, file: parsed });
      return parsed.results;
    } catch {
      return [];
    }
  }

  /** checksOf for sync callers — the recorded source file only (no walk). */
  private checksSyncOf(it: IndexedItem): Check[] {
    const base = this.fileChecksSyncOf(it);
    return [...base, ...this.ruleChecksSyncOf(it, new Set(base.map((c) => c.name)))];
  }

  /** The sync twin of fileChecksOf. */
  private fileChecksSyncOf(it: IndexedItem): BriefCheck[] {
    const inherited = this.inheritedChecksOf(it);
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      try {
        return [
          ...parseChecks(
            sectionBody(readFileSync(join(this.wsr.ws.root, it.meta.source), "utf8"), "Checks"),
          ),
          ...inherited,
        ];
      } catch {
        return inherited;
      }
    }
    return [...(it.checks ?? []), ...inherited];
  }

  /**
   * The verified badge (GL-0350): the item has checks and every check has a
   * passed `te verify` result. `results` is the latest stored result per
   * check — the UI shows its runner (actor) and when.
   */
  verifiedBadge(it: IndexedItem): { ok: boolean; results: VerifyResult[] } {
    const checks = this.checksSyncOf(it);
    const results = this.verifyOf(it);
    const latest = new Map<string, VerifyResult>();
    for (const r of results) if (!latest.has(r.check)) latest.set(r.check, r);
    const ok =
      checks.length > 0 && checks.every((c) => results.some((r) => r.check === c.name && r.passed));
    return { ok, results: [...latest.values()] };
  }

  /**
   * The verify results as observed values (TE-0311 / K3): each stored
   * result decorated with its derived freshness — `fresh` only while it
   * names the repo's current HEAD and sits inside the pack's declared
   * max_age — and its age for the item page. An unresolvable repo or a
   * bad timestamp can never read `fresh`.
   */
  async verifyView(
    it: IndexedItem,
  ): Promise<Array<VerifyResult & { freshness: Freshness; age_ms?: number }>> {
    const checks = this.checksSyncOf(it);
    const maxAge = observedMaxAgeMs(PACK, "verify");
    const firstRes = it.meta.targets[0]
      ? parseTargetRef(it.meta.targets[0]).resource
      : undefined;
    // one HEAD read per check — the same resolution the submit gate uses
    const heads = new Map<string, string | undefined>();
    for (const check of checks) {
      const resource = check.repo ?? firstRes;
      const dir = resource
        ? (it.claim?.paths?.[resource] ??
          this.wsr.ws.resources.get(resource)?.path ??
          this.repoDir(resource))
        : undefined;
      heads.set(
        check.name,
        dir && (await isRepo(dir)) ? await revParse(dir, "HEAD").catch(() => undefined) : undefined,
      );
    }
    const now = this.clock.now();
    return this.verifyOf(it).map((r) => {
      const head = heads.get(r.check);
      const fresh =
        (maxAge === undefined ||
          freshness({ observed_at: r.at }, maxAge, this.clock, now) === "fresh") &&
        (head === undefined || r.commit === head);
      return {
        ...r,
        freshness: fresh ? "fresh" : "stale",
        age_ms: observedAgeMs({ observed_at: r.at }, this.clock, now),
      };
    });
  }

  /**
   * The ops jobs that deployed one of this item's Evidence commits
   * (GL-0340): for each `commit <repo>@<sha>` line a job matches when its
   * recorded repo path resolves to the resource's path and the sha is an
   * ancestor of the job's recorded HEAD.
   */
  opsJobsForItem(it: IndexedItem): { id: string; playbook: string; status: string; version?: string }[] {
    let lines: string[] = [];
    try {
      const text = readFileSync(join(this.wsr.ws.plansDir, it.path), "utf8");
      lines = (sectionBody(text, "Evidence") ?? "").split("\n").map(stripTrailer);
    } catch {
      /* source-doc items keep evidence in the source file — try it */
      try {
        const text = readFileSync(join(this.wsr.ws.root, it.meta.source ?? ""), "utf8");
        lines = (sectionBody(text, "Evidence") ?? "").split("\n").map(stripTrailer);
      } catch {
        return [];
      }
    }
    const commits = lines
      .map((l) => /^- commit (\S+)@([0-9a-f]+)/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ repo: m[1], sha: m[2] }));
    if (!commits.length) return [];
    const jobs = new JobStore(this.wsr.ws.root, this.wsr.ws.plansDir, this.wsr.store.machine).listAll();
    const out: { id: string; playbook: string; status: string; version?: string }[] = [];
    const seen = new Set<string>();
    for (const c of commits) {
      const res = this.wsr.ws.resources.get(c.repo);
      if (!res?.path) continue;
      const dir = resolve(res.path);
      for (const job of jobs) {
        if (seen.has(job.id) || !job.repos) continue;
        for (const r of job.repos) {
          if (!r.commit || resolve(this.wsr.ws.root, r.path) !== dir) continue;
          try {
            execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", c.sha, r.commit], { windowsHide: true });
            out.push({ id: job.id, playbook: job.playbook, status: job.status, version: job.version });
            seen.add(job.id);
          } catch {
            /* the sha is not in this job's recorded HEAD */
          }
          break;
        }
      }
    }
    return out;
  }

  /**
   * Record one `te verify` result posted by the runner (GL-0358): the check
   * name must be one of the item's checks (else INVALID), the output tail is
   * kept to its last 50 lines, and the store writes the result file, the
   * `verified:` Evidence line and the event in one commit. The daemon never
   * runs the command — it only records.
   */
  async verifyResult(
    id: string,
    args: {
      check: string;
      exit_code: number;
      passed: boolean;
      commit?: string;
      output_tail?: string;
      output_sha256?: string;
    },
    actor: Session | "human",
  ): Promise<VerifyResult> {
    const it = this.item(id);
    const { checks } = await this.checksOf(it);
    if (!checks.some((c) => c.name === args.check)) {
      throw new InvalidError(`check '${args.check}' is not one of the item's checks`);
    }
    const tail = args.output_tail?.split("\n").slice(-50).join("\n");
    const result: VerifyResult = {
      check: args.check,
      exit_code: args.exit_code,
      passed: args.passed,
      commit: args.commit ?? "",
      at: this.clock.iso(),
      ...(args.output_sha256 ? { output_sha256: args.output_sha256 } : {}),
      ...(tail ? { output_tail: tail } : {}),
      actor: actor === "human" ? "human" : actor.id,
    };
    const at = result.commit ? ` @${result.commit.slice(0, 10)}` : "";
    const line = `- verified: ${result.check} — ${result.passed ? PASSED_TEXT : `not ${PASSED_TEXT}`} (exit ${result.exit_code})${at}`;
    await this.store.recordVerify(it.meta.id, result, line, this.actorFor(actor));
    return result;
  }

  /**
   * Open items whose Touches paths overlap `id`'s — a warning, never a
   * refusal (GL-0326). Only items an agent could pick up or is working on
   * count: ready or in_progress leaf items, not archived, not done/dropped.
   */
  async touchOverlaps(id: string): Promise<{ id: string; paths: string[] }[]> {
    const mine = await this.touchesOf(this.item(id));
    if (!mine.length) return [];
    const out: { id: string; paths: string[] }[] = [];
    for (const other of this.index.items.values()) {
      if (other.meta.id === id || other.meta.archived) continue;
      if (isContainerType(other.meta.type) || isSourceType(other.meta.type)) continue;
      if (other.meta.status !== READY_STATUS && other.meta.status !== PROGRESS_STATUS) continue;
      const paths = touchesOverlap(mine, await this.touchesOf(other));
      if (paths.length) out.push({ id: other.meta.id, paths });
    }
    return out;
  }

  /**
   * The item's Touches entries read synchronously — the recorded source
   * path only (TE-0344). The next()/dispatch held filter runs per call,
   * so it cannot await resolveSource's moved-file walk; the claim gate
   * uses the full async touchesOf.
   */
  private touchesOfSync(it: IndexedItem): Touch[] {
    let text = "";
    if (this.wsr.ws.config.mode === "overlay") {
      text = it.meta.source
        ? (resolveSourceSync(this.wsr.ws.root, it.meta.id, it.meta.source)?.text ?? "")
        : "";
    } else {
      try {
        text = readFileSync(join(this.wsr.ws.plansDir, it.path), "utf8");
      } catch {
        text = "";
      }
    }
    return parseTouches(text);
  }

  /**
   * TE-0344 touch_overlap: hold — ready-id → the in-flight item whose
   * claim holds its paths. "In flight" is the pack's in_progress phase
   * (in_progress plus the awaiting flag), not a status literal; a claim
   * on it locks the paths while it lives, live holder or not. Empty
   * unless the workspace sets touch_overlap: hold.
   */
  touchHeldIds(): Map<string, { id: string; paths: string[] }> {
    const held = new Map<string, { id: string; paths: string[] }>();
    if (this.wsr.ws.config.touch_overlap !== TOUCH_HOLD_MODE) return held;
    const holders: { id: string; touches: Touch[] }[] = [];
    for (const c of this.index.claims.values()) {
      const it = this.index.items.get(c.item);
      if (!it || phaseOf(PACK, it.meta.status) !== KERNEL_PHASES[2]) continue;
      const touches = this.touchesOfSync(it);
      if (touches.length) holders.push({ id: c.item, touches });
    }
    if (!holders.length) return held;
    for (const i of this.index.readyItems()) {
      if (isContainerType(i.meta.type) || isSourceType(i.meta.type)) continue;
      const mine = this.touchesOfSync(i);
      if (!mine.length) continue;
      for (const h of holders) {
        const paths = touchesOverlap(mine, h.touches);
        if (paths.length) {
          held.set(i.meta.id, { id: h.id, paths });
          break;
        }
      }
    }
    return held;
  }

  /**
   * TE-0344 touch_overlap: hold — an agent claim on an item whose
   * Touches overlap an in-flight claimed item's is refused with the
   * holder id. Runs inside the store's serialized guard — the claim set
   * it reads is the committed one. The human's humanClaim never runs it.
   */
  private async touchHoldGuard(it: IndexedItem): Promise<void> {
    if (this.wsr.ws.config.touch_overlap !== TOUCH_HOLD_MODE) return;
    const mine = await this.touchesOf(it);
    if (!mine.length) return;
    for (const c of this.index.claims.values()) {
      if (c.item === it.meta.id) continue;
      const other = this.index.items.get(c.item);
      if (!other || phaseOf(PACK, other.meta.status) !== KERNEL_PHASES[2]) continue;
      const paths = touchesOverlap(mine, await this.touchesOf(other));
      if (paths.length) {
        throw new ClaimRefusedError(
          `touch_overlap hold: ${c.item} is in progress — its claim by ${c.holder} on ${c.machine} holds ${paths.join(", ")} — frees when ${c.item} leaves in progress`,
          c.holder,
          c.machine,
        ).withNext(`query {status:"${READY_STATUS}"}`);
      }
    }
  }

  /** All pairwise Touches overlaps among open leaf items — for the board chip. */
  async overlapMap(): Promise<Map<string, { id: string; paths: string[] }[]>> {
    const open = [...this.index.items.values()].filter(
      (i) =>
        !i.meta.archived &&
        !isContainerType(i.meta.type) &&
        !isSourceType(i.meta.type) &&
        (i.meta.status === READY_STATUS || i.meta.status === PROGRESS_STATUS),
    );
    const touches = new Map<string, Touch[]>();
    for (const i of open) touches.set(i.meta.id, await this.touchesOf(i));
    const map = new Map<string, { id: string; paths: string[] }[]>();
    const push = (k: string, v: { id: string; paths: string[] }) =>
      map.set(k, [...(map.get(k) ?? []), v]);
    for (const a of open)
      for (const b of open) {
        if (b.meta.id <= a.meta.id) continue;
        const paths = touchesOverlap(touches.get(a.meta.id)!, touches.get(b.meta.id)!);
        if (!paths.length) continue;
        push(a.meta.id, { id: b.meta.id, paths });
        push(b.meta.id, { id: a.meta.id, paths });
      }
    return map;
  }

  /**
   * Overlay mode: the item's task file (frontmatter stripped), found by its
   * recorded path or, after a rename/move, by its `te:` tag. `missing` when
   * the item records a source that no longer exists anywhere.
   */
  private async source(
    it: IndexedItem,
  ): Promise<
    | { path: string; text: string; moved: boolean; simple?: { path: string; text: string } }
    | { path: string; missing: true }
    | undefined
  > {
    if (this.wsr.ws.config.mode !== "overlay" || !it.meta.source) return undefined;
    const root = this.wsr.ws.root;
    const main = await resolveSource(root, it.meta.id, it.meta.source);
    if (!main) return { path: it.meta.source, missing: true };
    const simple = it.meta.simple_source
      ? await resolveSource(root, it.meta.id, it.meta.simple_source, { simple: true })
      : undefined;
    // TE-0178: no companion — the ## Simple section inside the task file
    const inline = !simple ? sectionBody(main.text, "Simple")?.trim() : undefined;
    return {
      path: main.path,
      text: stripFrontmatter(main.text),
      moved: main.moved,
      ...(simple ? { simple: { path: simple.path, text: stripFrontmatter(simple.text) } } : {}),
      ...(inline ? { simple: { path: `${main.path}#simple`, text: inline } } : {}),
    };
  }

  query(
    filter: Parameters<Index["query"]>[0] & { parent?: string } & FolderFilter,
    session?: Session,
    scope?: string,
  ): IndexedItem[] {
    const { folder, sub, set, unfiled, ...indexFilter } = filter;
    const selector = this.folderSelector({ folder, sub, set, unfiled });
    // TE-0793: the session focus narrows the result — scope=all widens it
    const focusApps = this.focusAppIdSet(session, scope);
    // TEO-0017: batch: words leave the plain-text query — the index knows
    // no batch store — and post-filter on the membership the daemon reads
    // fresh, so a grown member joins the answer the moment it is written
    const batchSearch = splitBatchSearchQuery(indexFilter.q);
    if (batchSearch.clauses.length) {
      if (batchSearch.q === undefined) delete indexFilter.q;
      else indexFilter.q = batchSearch.q;
    }
    const batchMemberships = batchSearch.clauses.length ? this.batchMemberships() : undefined;
    const items = this.index
      .query(indexFilter)
      .filter((it) => this.folderMatches(it, selector))
      .filter((it) => this.focusMatch(it, focusApps))
      .filter(
        (it) =>
          !batchSearch.clauses.length ||
          matchesBatchSearchClauses(
            { batch_membership: batchMemberships?.get(it.meta.id.toUpperCase()) },
            batchSearch.clauses,
          ),
      );
    if (filter.parent === undefined) return items;
    // TE-0357: `parent` keeps only the item's children — the index's derived
    // child edges, so a bare id and a ws:ID ref mean the same thing
    const raw = filter.parent;
    const pid = (raw.includes(":") ? raw.slice(raw.lastIndexOf(":") + 1) : raw).toUpperCase();
    const kids = new Set(this.index.items.get(pid)?.children ?? []);
    return items.filter((i) => kids.has(i.meta.id));
  }

  /**
   * TE-0542 / SV6: a pack-declared view — the same compact text and JSON
   * data `/agent/view/<id>` and `GET /api/view/<id>` answer. An unknown
   * id refuses with the ids the workspace does declare.
   */
  view(id: string, filter?: unknown): ViewAnswer {
    const packs = this.index.loadedPacks();
    const resolved = findView(packs, id);
    if (!resolved) throw unknownViewError(packs, id);
    return renderView(this.index, packs, resolved, filter);
  }

  /**
   * TE-0578 / PS4: a view's pack screen module, read-only — the web
   * dynamic-imports it. An unknown view refuses like view() does; a view
   * without `screen:` (or whose file left the pack folder) is a 404.
   */
  viewScreen(id: string): { file: string; text: string } {
    const packs = this.index.loadedPacks();
    const resolved = findView(packs, id);
    if (!resolved) throw unknownViewError(packs, id);
    const file = packScreenFile(resolved.pack, resolved.view);
    if (file === undefined) {
      throw new NotFoundError(
        resolved.view.screen === undefined
          ? `view '${id}' declares no screen`
          : `view '${id}' screen '${resolved.view.screen}' is not in the pack folder`,
      );
    }
    return { file, text: readFileSync(file, "utf8") };
  }

  graph(opts: MermaidOpts): string {
    return renderMermaid(this.index, { ...opts, autoAcceptAt: (it) => this.autoAcceptAt(it) });
  }

  graphData(opts: MermaidOpts) {
    return renderGraphData(this.index, { ...opts, autoAcceptAt: (it) => this.autoAcceptAt(it) });
  }

  /** All descendant ids of an item (children recursively, parent-cycle safe). */
  descendants(id: string): string[] {
    return this.index.descendants(id);
  }

  /** The problems chip's expandable list — the same set plan_problems counts. */
  planProblemList(id: string) {
    const it = this.item(id);
    return { problems: this.index.planProblemItems(it.meta.id) };
  }

  /**
   * LC4 (TE-0569): the findings list is incremental per workspace —
   * opsFor() builds a fresh WorkspaceOps per request, so the state keys
   * on the runtime, not the instance. A write delta names the changed
   * item ids; their findings plus their referrers' (depends_on, parent,
   * relates — the refs the per-item sections read) recompute, everything
   * else is served from the per-section cache. The workspace-wide
   * sections (claims, twins, rules, ops documents, git, lessons) are
   * cheap enough to recompute on every pass or carry their own file
   * signatures; a one-minute clock bucket still bounds the time-based
   * rules. An index without a ChangeLog falls back to the TE-0550
   * whole-key cache.
   */
  async findings(): Promise<Finding[]> {
    const run = async () => this.findingsInner();
    return this.links?.withHealthPass ? this.links.withHealthPass(run) : run();
  }

  private async findingsInner(): Promise<Finding[]> {
    // TE-0868: every linked or registered source gets one bounded probe here,
    // so a returned source clears its finding without a consumer edit.
    await this.links?.refresh?.();
    const idx = this.index;
    const st = this.findingsState();
    const bucket = Math.floor(this.clock.now() / 60_000);
    const sigParts = this.findingsFileSignatureParts();
    const fileSig = sigParts.join(";");
    const packSig = `${sigParts[1]};${sigParts[2]}`;
    const folderSig = folderSignature(idx);
    // inputs outside the index and the item deltas: the claim set, the
    // event tree, the overlay's own findings and the index-level knobs
    // the finding sections read (review_unblocks, attempts, stale_after)
    const extraSig = [
      this.claimsSignature(),
      eventsSignature(join(this.wsr.ws.plansDir, "events")),
      JSON.stringify(this.wsr.overlay?.findings() ?? null),
      JSON.stringify(this.watchPathErrors()),
      `${idx.reviewUnblocks}:${idx.maxAttempts}:${idx.staleAfterMs}`,
      // TE-0868: missing `links:` roots and every foreign App source the
      // health pass reads — a restored workspace clears without an edit
      (this.links?.missing() ?? []).slice().sort().join(","),
      this.links?.appHealthSignature?.(idx) ?? "",
    ].join("|");
    const changes = idx.changes;

    if (!changes) {
      const key = this.findingsCacheKey();
      if (st.result && st.legacyKey === key) return st.result;
      const out = await this.assembleFindings(st, null, fileSig, bucket);
      st.result = out;
      st.legacyKey = key;
      st.seeded = true;
      return out;
    }

    const indexSwapped = st.seeded && st.index !== idx;
    const epochChanged =
      indexSwapped || (st.seeded && (st.folderSig !== folderSig || st.packSig !== packSig));
    if (
      st.result &&
      st.version === changes.current &&
      st.fileSig === fileSig &&
      st.bucket === bucket &&
      st.extraSig === extraSig &&
      !epochChanged
    ) {
      return st.result;
    }

    let dirty: Set<string> | null;
    if (!st.seeded) {
      dirty = null;
    } else {
      const d = changes.since(st.version);
      dirty = d.full ? null : new Set([...d.changed, ...d.removed]);
    }
    if (dirty && epochChanged) dirty = null;

    const out = await this.assembleFindings(st, dirty, fileSig, bucket);
    // the input signatures move only after a successful assembly — a throw
    // must leave the cache keyed on the version it actually reflects, or
    // the next call would serve the stale result as current
    st.version = changes.current;
    st.fileSig = fileSig;
    st.bucket = bucket;
    st.folderSig = folderSig;
    st.packSig = packSig;
    st.extraSig = extraSig;
    st.index = idx;
    st.result = out;
    st.seeded = true;
    return out;
  }

  private findingsState(): FindingsState {
    let st = findingsStates.get(this.wsr);
    if (!st) {
      st = {
        version: -1,
        seeded: false,
        sections: new Map(),
        referrers: new Map(),
        outRefs: new Map(),
        adjacencyBuilt: false,
      };
      findingsStates.set(this.wsr, st);
    }
    return st;
  }

  /**
   * What can change findings() on an index without a ChangeLog: revision,
   * the claim set, the event tree, overlay findings, the clock bucket —
   * and every file input the index cannot see: lessons, ops documents,
   * repo context cards, pack overrides, probe rows, the observed stores,
   * AGENTS.md/.gitattributes, daemon.json and the web bundle stamp.
   */
  private findingsCacheKey(): string {
    return [
      this.index.revision,
      this.claimsSignature(),
      eventsSignature(join(this.wsr.ws.plansDir, "events")),
      JSON.stringify(this.wsr.overlay?.findings() ?? null),
      JSON.stringify(this.watchPathErrors()),
      this.findingsFileSignature(),
      (this.links?.missing() ?? []).slice().sort().join(","),
      this.links?.appHealthSignature?.(this.index) ?? "",
      Math.floor(this.clock.now() / 60_000),
    ].join("|");
  }

  /** The claim set's signature — holder, machine, last_seen, conflicted. */
  private claimsSignature(): string {
    return [...this.index.claims.values()]
      .map((c) => `${c.item}:${c.holder}:${c.machine}:${c.last_seen}:${c.conflicted ? 1 : 0}`)
      .sort()
      .join(";");
  }

  /**
   * TE-0755: paths the plans watcher and the overlay tracker could not
   * read (ELOOP symlink loops, EACCES, …) — one entry per path, kept for
   * the watcher's lifetime so the finding clears only on daemon restart.
   */
  private watchPathErrors(): { path: string; code?: string; message: string }[] {
    return [
      ...(this.wsr.watcher?.errors() ?? []),
      ...(this.wsr.overlay?.errors() ?? []),
    ];
  }

  /** The inbox line for each survived watcher error — names the bad path. */
  private watchErrorFindings(): Finding[] {
    // both watchers hit a full watch limit together — one finding (TE-0812)
    const byPath = new Map(this.watchPathErrors().map((e) => [e.path, e]));
    return [...byPath.values()].map((e) => ({
      severity: "warning",
      kind: "watcher_error",
      path: e.path,
      owner: "human",
      fix:
        e.path === WATCH_LIMIT_PATH
          ? "raise fs.inotify.max_user_watches with sysctl, then restart the daemon"
          : "remove or fix the path so the watcher can read it",
      message: `watcher cannot read ${e.path}${e.code ? ` (${e.code})` : ""}: ${e.message}`,
    }));
  }

  /**
   * TE-0868 / E6-11: link health is derived, never stored — one warning per
   * broken App link target plus one per `links:` root that does not resolve.
   * Permission stays a separate axis: AppAccess answers FORBIDDEN for an
   * unpublished App and the health pass does not call that broken.
   */
  private linkHealthFindings(idx: Index): Finding[] {
    const out = this.links?.appHealth?.(idx, this.wsr.ws.name) ?? [];
    for (const name of this.links?.missing() ?? []) {
      out.push({
        severity: "warning",
        kind: "workspace_link",
        path: join(this.wsr.ws.plansDir, "workspace.yaml"),
        fix: "restore the linked workspace root or update the links: entry",
        message: `workspace link '${name}' does not resolve — restore its root or update links:`,
      });
    }
    return out;
  }

  /**
   * Stat signature of the files findings() reads outside the index —
   * a change to any of them must bust the caches that key on it, not
   * wait out the clock bucket.
   */
  private findingsFileSignature(): string {
    return this.findingsFileSignatureParts().join(";");
  }

  private findingsFileSignatureParts(): string[] {
    const plansDir = this.wsr.ws.plansDir;
    const root = this.wsr.ws.root;
    const teDir = teHome(this.home);
    const taskRoot = taskFolderOf(plansDir);
    return [
      directorySignature(plansDir, join(plansDir, "lessons")),
      directorySignature(plansDir, join(plansDir, "mandates")),
      directorySignature(plansDir, join(plansDir, "packs")),
      directorySignature(taskRoot, join(taskRoot, "packs")),
      directorySignature(root, join(root, "machines")),
      directorySignature(root, join(root, "envs")),
      directorySignature(root, join(root, "ops")),
      directorySignature(root, join(root, "repos")),
      directorySignature(teDir, join(teDir, "ops-probes")),
      directorySignature(teDir, join(teDir, "observed", this.wsr.ws.name)),
      fileStamp(join(plansDir, "workspace.yaml")),
      fileStamp(join(taskRoot, "AGENTS.md")),
      fileStamp(join(taskRoot, ".gitattributes")),
      fileStamp(join(teDir, "daemon.json")),
      webBundleStamp(),
    ];
  }

  /**
   * Assemble the findings list: the cheap workspace-wide sections fresh,
   * the per-item sections from the cache after recomputing `dirty`
   * (null = every item). Order matches validate() + the TE-0550 tail.
   */
  private async assembleFindings(
    st: FindingsState,
    dirty: Set<string> | null,
    fileSig: string,
    bucket: number,
  ): Promise<Finding[]> {
    const idx = this.index;
    const ctx = scanCtx(idx, this.findingsOpts(null));
    this.updateItemFindings(st, dirty, ctx);

    // the file/git readers keep their own signatures inside the pass
    const plansRepoRoot = await this.plansRepoRootCached(st, fileSig);
    const lessons = await this.liveLessonsCached(st, fileSig);
    const lessonUse = new Map<string, { shown: number; at?: number }>();
    const lessonUnusedAfterMs = this.lessonUnusedAfterMs();
    if (lessonUnusedAfterMs > 0) {
      for (const [key, obs] of this.lessonShownStore().list()) {
        const at = Date.parse(obs.observed_at);
        lessonUse.set(lessonShownRef(key), {
          shown: obs.value.shown,
          ...(Number.isFinite(at) ? { at } : {}),
        });
      }
    }
    const opts = this.findingsOpts(plansRepoRoot, lessons, lessonUse, lessonUnusedAfterMs);

    return [
      ...prefixFindings(idx, ctx),
      ...this.emitItemSection(st, "link"),
      ...this.emitItemSection(st, "refs"),
      ...claimFindings(idx, ctx),
      ...this.emitItemSection(st, "target"),
      ...cardinalityFindings(PACK, idx),
      ...shapeFindings(idx),
      ...this.emitItemSection(st, "type"),
      ...this.emitItemSection(st, "date"),
      ...resolveFindings(idx),
      ...decisionAppsFindings(idx),
      ...appDomainFindings(idx),
      ...appSkillFindings(idx),
      ...appLinkFindings(idx),
      ...appOwnerFindings(idx, opts),
      ...this.linkHealthFindings(idx),
      ...validationRuleFindings(idx.loadedPacks(), validationNodesOf(idx)),
      ...twinItemFindings(idx),
      ...fileReferenceFindings(idx, ctx),
      ...this.emitItemSection(st, "simple"),
      ...claimOverlapFindings(idx, opts.roots),
      ...workspaceFindings(idx, opts, ctx),
      ...this.deadClaimFindings(),
      ...this.selectorScopeFindings(),
      ...this.opsDocFindings(st, fileSig),
      ...(this.wsr.overlay?.findings() ?? []),
      ...this.watchErrorFindings(),
      ...this.emitItemSection(st, "check"),
      ...this.probeFindingsCached(st, fileSig),
      ...this.emitItemSection(st, "spawn"),
      ...(await this.doneBranchFindingsCached(st, fileSig, bucket)),
    ];
  }

  /** The ValidateOpts findings() reports under — file readers injected. */
  private findingsOpts(
    plansRepoRoot: string | null,
    lessons?: { ref: string; at: number; text: string; path: string; kind: string }[],
    lessonUse?: Map<string, { shown: number; at?: number }>,
    lessonUnusedAfterMs?: number,
  ): ValidateOpts {
    const lessonsStaleAfterMs = this.lessonsStaleAfterMs();
    const memoryReviewAfterMs = this.memoryReviewAfterMs();
    return {
      now: this.clock.now(),
      staleAfterMs: parseDuration(this.wsr.ws.config.stale_after),
      roots: resourceRoots(this.wsr.ws),
      contextDir: join(this.wsr.ws.root, "repos"),
      repoNames: [...resolveRepoDirs(this.wsr.ws, this.home).keys()],
      appNames: knownAppNames(this.wsr.ws.root),
      // TE-0608 / RL4: a selector's check:<name> must name a rule_checks entry
      ruleCheckNames: Object.keys(this.wsr.ws.config.rule_checks),
      reviewModels: this.wsr.ws.config.review_models,
      // TE-0655: agent_models drift — live sessions' declared models; the
      // run.* command fallback reads machine.yaml inside the check
      agentModels: this.wsr.ws.config.agent_models
        ? {
            map: this.wsr.ws.config.agent_models,
            sessions: this.sessions
              .list()
              .filter((s) => s.workspace === undefined || s.workspace === this.wsr.ws.name)
              .map((s) => ({ agent: s.agent, ...(s.model !== undefined ? { model: s.model } : {}) })),
          }
        : undefined,
      daemonHome: this.home,
      plansRepoRoot,
      // TE-0704: a mirror item's `ws:ID` source resolves against the loaded
      // workspaces, then the declared links — a mirror needs a registered
      // workspace, a relates ref a linked one
      mirrorSourceStatus: (ref) => {
        try {
          const p = parseItemRef(ref);
          if (!p.workspace) return undefined;
          return (
            this.workspaces?.get(p.workspace)?.store.idx.items.get(p.id)?.meta.status ??
            this.links?.index(p.workspace)?.items.get(p.id)?.meta.status
          );
        } catch {
          return undefined;
        }
      },
      // TE-0849: a file_ref's repo name resolves through the same
      // repo-dir map `te verify` Checks `repo:` names use
      fileRepoDir: (name) => this.repoDir(name),
      // TE-0888: the ownership findings read the registry and the other
      // loaded workspaces — both absent in a single-workspace test rig,
      // which keeps the checks dormant there
      workspaceName: this.wsr.ws.name,
      ...this.appOwnerValidateOpts(),
      ...(lessons ? { lessons } : {}),
      ...(lessonsStaleAfterMs !== undefined ? { lessonsStaleAfterMs } : {}),
      ...(memoryReviewAfterMs > 0 ? { memoryReviewAfterMs } : {}),
      ...(lessonUse ? { lessonUse } : {}),
      ...(lessonUnusedAfterMs !== undefined ? { lessonUnusedAfterMs } : {}),
    };
  }

  /**
   * Recompute the per-item sections for the dirty ids and their
   * referrers, then drop the cache entries of removed ids. `dirty` null
   * rebuilds every item (first pass, folder/pack epoch change, a
   * ChangeLog `full` answer).
   */
  private updateItemFindings(st: FindingsState, dirty: Set<string> | null, ctx: ScanCtx): void {
    const idx = this.index;
    if (!st.adjacencyBuilt || dirty === null) {
      st.referrers.clear();
      st.outRefs.clear();
      for (const id of idx.items.keys()) this.refreshItemRefs(st, id);
      st.adjacencyBuilt = true;
    } else {
      for (const id of dirty) this.refreshItemRefs(st, id);
    }

    let recompute: Set<string>;
    if (dirty === null) {
      recompute = new Set(idx.items.keys());
    } else {
      recompute = new Set(dirty);
      for (const id of dirty) {
        for (const r of st.referrers.get(id) ?? []) recompute.add(r);
      }
    }
    const existing = [...recompute].filter((id) => idx.items.has(id));
    const idSet = new Set(existing);
    const removed = [...recompute].filter((id) => !idx.items.has(id));
    for (const name of ITEM_SECTIONS) {
      const m = st.sections.get(name);
      if (!m) continue;
      for (const id of existing) m.delete(id);
      for (const id of removed) m.delete(id);
    }

    const item = (id: string) => idx.items.get(id)!;
    this.fillItemSection(
      st,
      "link",
      existing.flatMap((id) => itemLinkFindings(idx, item(id), ctx)),
    );
    this.fillItemSection(st, "refs", folderReferenceFindings(idx, idSet));
    this.fillItemSection(
      st,
      "target",
      existing.flatMap((id) => itemTargetFindings(item(id))),
    );
    this.fillItemSection(st, "type", typeFieldFindings(idx, idSet));
    this.fillItemSection(st, "date", dateFieldFindings(idx, idSet));
    this.fillItemSection(
      st,
      "simple",
      existing.flatMap((id) => simpleFindings(item(id), ctx)),
    );
    this.fillItemSection(st, "check", this.checkFindings(idSet));
    this.fillItemSection(st, "spawn", this.spawnTemplateFindings(idSet));
  }

  /** Rebuild one item's out-refs and its place in the referrer sets. */
  private refreshItemRefs(st: FindingsState, id: string): void {
    for (const t of st.outRefs.get(id) ?? []) {
      const s = st.referrers.get(t);
      if (s) {
        s.delete(id);
        if (!s.size) st.referrers.delete(t);
      }
    }
    const it = this.index.items.get(id);
    const refs = it ? itemRefIds(it) : [];
    st.outRefs.set(id, refs);
    for (const t of refs) {
      let s = st.referrers.get(t);
      if (!s) st.referrers.set(t, (s = new Set()));
      s.add(id);
    }
  }

  /** Merge one section's fresh findings into the per-item cache. */
  private fillItemSection(st: FindingsState, name: string, findings: Finding[]): void {
    let m = st.sections.get(name);
    if (!m) st.sections.set(name, (m = new Map()));
    for (const f of findings) {
      if (!f.item) continue;
      const l = m.get(f.item) ?? [];
      l.push(f);
      m.set(f.item, l);
    }
  }

  /** One section's cached findings in index order — validate()'s order. */
  private emitItemSection(st: FindingsState, name: string): Finding[] {
    const m = st.sections.get(name);
    if (!m?.size) return [];
    const out: Finding[] = [];
    for (const it of this.index.items.values()) {
      const f = m.get(it.meta.id);
      if (f) out.push(...f);
    }
    return out;
  }

  /** claims whose holder session ended on this machine — warn now, not
   *  after the stale_after day (dead claims refresh every pass). */
  private deadClaimFindings(): Finding[] {
    return [...this.index.claims.values()]
      .filter((c) => {
        if (!this.claimDead(c)) return false;
        const st = this.index.items.get(c.item)?.meta.status;
        return st !== undefined && !isTerminal(st);
      })
      .map((c) => ({
        severity: "warning" as const,
        kind: "dead_claim" as const,
        item: c.item,
        message: `claim by ${c.holder} — its session ended; another agent can take it over (claim), or release it`,
      }));
  }

  /**
   * TE-0800: an app:/group: entry in a mandate scope or the dispatch
   * filter that names no App (or no declared app_group) — the clause
   * would match nothing, so te validate says so here instead of the
   * selector silently selecting zero items. `unresolved_ref`, the same
   * kind a decision record's apps string carries when no App answers.
   */
  private selectorScopeFindings(): Finding[] {
    const out: Finding[] = [];
    const appNames = new Set<string>();
    for (const it of this.index.items.values()) {
      const p = this.index.packOf(it);
      if (p?.name !== APPS_PACK) continue;
      for (const k of keyValues(p, it.meta)) appNames.add(k.toLowerCase());
    }
    const groups = (
      this.wsr.ws.config as typeof this.wsr.ws.config & {
        app_groups?: Record<string, string[]>;
      }
    ).app_groups;
    const groupNames = new Set(Object.keys(groups ?? {}).map((g) => g.toLowerCase()));
    const check = (scope: string, where: string, path: string) => {
      let filter: ReturnType<typeof parseDispatchFilter>;
      try {
        filter = parseDispatchFilter(scope);
      } catch {
        return;
      }
      for (const clause of filter.clauses) {
        const t = clause.target;
        if (t.kind === "app" && !appNames.has(t.name)) {
          out.push({
            severity: "warning",
            kind: "unresolved_ref",
            path,
            fix: "name an App id or alias, or drop the app: entry",
            message: `${where} app:${t.name} names no App`,
          });
        }
        if (t.kind === "group" && !groupNames.has(t.name)) {
          out.push({
            severity: "warning",
            kind: "unresolved_ref",
            path,
            fix: "name a declared app_groups entry, or drop the group: entry",
            message: `${where} group:${t.name} names no app_group`,
          });
        }
      }
    };
    const dispatchFilter = this.wsr.ws.config.dispatch?.filter;
    if (dispatchFilter?.trim()) {
      check(dispatchFilter, "dispatch filter", "workspace.yaml");
    }
    for (const m of this.mandates.list()) {
      check(m.scope, `mandate ${m.id} scope`, join(this.mandates.dir, `${m.id}.json`));
    }
    return out;
  }

  /** The ops document findings — machines/envs/playbooks/targets/trans —
   *  cached on the file signature: they read no item state. */
  private opsDocFindings(st: FindingsState, fileSig: string): Finding[] {
    if (st.opsDocs?.key === fileSig) return st.opsDocs.findings;
    const machines = loadMachines(this.wsr.ws.root);
    const machineIds = new Set(machines.flatMap((m) => (m.machine ? [m.machine.id] : [])));
    const findings = [
      ...playbookFindings(loadPlaybooks(this.wsr.ws.root), this.wsr.ws.config.targets),
      ...machineFindings(machines),
      ...envFindings(loadEnvs(this.wsr.ws.root), machineIds),
      ...unitFindings(
        this.wsr.ws.root,
        loadUnits(this.wsr.ws.root),
        machines,
        loadApps(this.wsr.ws.root),
      ),
      ...targetMachineFindings(this.wsr.ws.config.targets, machines),
      ...transFindings(this.wsr.ws.root, machineIds),
    ];
    st.opsDocs = { key: fileSig, findings };
    return findings;
  }

  /** Probe down alerts — cached on the file signature (probe rows live
   *  under ops-probes/, inside it). */
  private probeFindingsCached(st: FindingsState, fileSig: string): Finding[] {
    if (st.probe?.key === fileSig) return st.probe.findings;
    const findings = this.probeFindings();
    st.probe = { key: fileSig, findings };
    return findings;
  }

  /** liveLessons() cached on the file signature — the lessons dir is
   *  inside it. */
  private async liveLessonsCached(
    st: FindingsState,
    fileSig: string,
  ): Promise<{ ref: string; at: number; text: string; path: string; kind: string }[]> {
    if (st.lessons?.key !== fileSig) {
      st.lessons = { key: fileSig, rows: await this.liveLessons() };
    }
    return st.lessons.rows;
  }

  /** SC-11: the plans git repo root — null when the plans dir is no repo.
   *  Cached on the file signature: it only moves when the tree does. */
  private async plansRepoRootCached(st: FindingsState, fileSig: string): Promise<string | null> {
    if (st.plansRepoRootSig !== fileSig) {
      st.plansRepoRoot = await git(this.wsr.ws.plansDir, ["rev-parse", "--show-toplevel"])
        .then((t) => t.trim())
        .catch(() => null);
      st.plansRepoRootSig = fileSig;
    }
    return st.plansRepoRoot ?? null;
  }

  /** Done items whose work branches still have commits outside their base
   *  branch — the git scan is the expensive part, so it caches on the
   *  done-set, the file signature and the clock bucket. */
  private async doneBranchFindingsCached(
    st: FindingsState,
    fileSig: string,
    bucket: number,
  ): Promise<Finding[]> {
    const doneSig = JSON.stringify(
      [...this.index.items.values()]
        .filter((i) => i.meta.status === DONE_STATUS)
        .map((i) => [i.meta.id, i.meta.status])
        .sort(),
    );
    const key = `${doneSig}|${fileSig}|${bucket}`;
    if (st.doneBranch?.key !== key) {
      st.doneBranch = { key, findings: await this.doneBranchFindings() };
    }
    return st.doneBranch.findings;
  }

  /**
   * Probe down alerts (GL-0338): one inbox line per target whose newest
   * stored probe row is not ok — derived from the GL-0335 history, so a
   * target that recovers clears by itself and a not_reachable target
   * (nothing stored, GL-0337) never lands here.
   */
  private probeFindings(): Finding[] {
    const out: Finding[] = [];
    for (const t of Object.keys(this.wsr.ws.config.targets)) {
      const hist = probeHistory(t, this.home);
      const last = hist[hist.length - 1];
      if (!last || last.ok) continue;
      const since = probeStats(hist).last_state_change ?? last.ts;
      out.push({
        severity: "warning",
        kind: "ops_probe",
        path: "workspace.yaml",
        message: `target '${t}' probe is not ok since ${since}${last.error ? ` — ${last.error}` : last.exit_code !== undefined ? ` — exit ${last.exit_code}` : ""} (by ${last.by})`,
      });
    }
    return out;
  }

  /**
   * `## Checks` findings (GL-0348): a section that does not parse, a check
   * with no run, a check naming a repo outside the item's Touches, and a
   * duplicate check name. Cached per file by mtime — findings() runs on
   * every request and must not re-read unchanged task files.
   */
  private checkFindings(ids?: ReadonlySet<string>): Finding[] {
    const out: Finding[] = [];
    const overlay = this.wsr.ws.config.mode === "overlay";
    for (const it of this.index.items.values()) {
      if (ids && !ids.has(it.meta.id)) continue;
      const file =
        overlay && it.meta.source
          ? join(this.wsr.ws.root, it.meta.source)
          : join(this.wsr.ws.plansDir, it.path);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(file).mtimeMs;
      } catch {
        continue; // missing source has its own overlay finding
      }
      const cached = checkFileCache.get(file);
      if (cached?.mtimeMs === mtimeMs) {
        out.push(...this.checkFindingsOf(it, cached));
        continue;
      }
      let entry: ChecksAndTouches;
      try {
        const text = readFileSync(file, "utf8");
        entry = {
          mtimeMs,
          touches: parseTouches(text),
          ...(() => {
            try {
              return { checks: overlay ? parseChecks(sectionBody(text, "Checks")) : it.checks ?? [], error: undefined };
            } catch (e) {
              return { checks: [] as Check[], error: e instanceof Error ? e.message : String(e) };
            }
          })(),
        };
      } catch {
        continue;
      }
      checkFileCache.set(file, entry);
      out.push(...this.checkFindingsOf(it, entry));
    }
    return out;
  }

  /** The findings for one item's cached checks+touches. */
  private checkFindingsOf(it: IndexedItem, c: ChecksAndTouches): Finding[] {
    const id = it.meta.id;
    const f = (message: string): Finding => ({ severity: "error", kind: "check", item: id, path: it.path, message });
    if (c.error) return [f(`${id}: ${c.error}`)];
    return checkFaults(c.checks, c.touches).map((m) => f(`${id}: ${m}`));
  }

  // ---- agent writes -----------------------------------------------------

  /**
   * The claimed-item check: an existing claim refuses unless this is a
   * same-machine takeover — an AI-flagged submission (in_review + issues)
   * another session here may fix, or an in_progress item whose holder can't
   * act from this daemon (dead session). The state machine makes the final
   * call inside the write queue (holderAway via ctx).
   */
  private assertClaimable(it: IndexedItem, session: Session): void {
    const mine = it.claim;
    if (!mine) return;
    const taker = { kind: "agent" as const, machine: session.machine };
    const holder = this.holderState(mine.holder);
    const takeover =
      (it.meta.status === REVIEW_STATUS &&
        it.meta.ai_review?.verdict === "issues" &&
        !it.meta.ai_review.needs_human &&
        mayTakeClaim(taker, mine, holder, { flagged: true })) ||
      (it.meta.status === PROGRESS_STATUS && mayTakeClaim(taker, mine, holder));
    if (!takeover) {
      throw new ClaimRefusedError(
        `already claimed by ${mine.holder} on ${mine.machine} — release on ${mine.machine} or by the human here`,
        mine.holder,
        mine.machine,
      ).withNext(`query {status:"${READY_STATUS}"}`);
    }
  }

  /**
   * TE-0386 / K4: which pick mode this claim maps to, so the gate asks
   * admit() the same question the dispatcher asks — a ready item is a
   * "work" pick, a flagged submission is a "fix" pick and a stranded
   * in-progress item is a "takeover" pick. Other statuses have no pick;
   * the state machine answers for them.
   */
  private claimMode(it: IndexedItem): Mode | undefined {
    const status = it.meta.status;
    if (status === READY_STATUS) return "work";
    if (status === PROGRESS_STATUS) return "takeover";
    if (
      status === REVIEW_STATUS &&
      it.meta.ai_review?.verdict === "issues" &&
      !it.meta.ai_review.needs_human
    ) {
      return "fix";
    }
    return undefined;
  }

  /** TE-0386 / K4: the item as admit() sees it — the same projection the
   *  dispatcher builds, minus touch_held_by (touchHoldGuard owns that
   *  refusal text here). */
  private claimRunItem(it: IndexedItem, policy?: EffectivePolicy): RunItem {
    const meta = it.meta;
    const p = policy ?? this.dispatchItemPolicy(it);
    return {
      id: meta.id,
      status: meta.status,
      title: meta.title,
      type: meta.type,
      parent: meta.parent,
      domains: meta.domains,
      // TE-0799: the effective tier — a stored tier below the policy's
      // min_tier counts as min_tier here too; min_tier rides along so an
      // untiered session hits the floor's own refusal
      tier: this.policyTier(meta.tier, p),
      ...(p.min_tier ? { min_tier: p.min_tier.value } : {}),
      attempts: meta.attempts,
      dispatch_blocked: meta.dispatch_blocked,
      dispatch_push: meta.dispatch_push,
      drop_request: meta.drop_request,
      waits_on: storedWaitsOn(meta as unknown as Record<string, unknown>),
      paused_by: it.paused_by,
      paused_status: it.paused_status,
      findings: meta.findings?.length,
      claim: it.claim ? { ...it.claim, dead: this.claimDead(it.claim) } : null,
      ai_review: meta.ai_review,
      submitted_model: meta.submitted_model,
      reviewer_selection: meta.reviewer_selection,
      question: meta.question,
    };
  }

  /**
   * TE-0386 / K4: the ops-side admission view — the claiming session is
   * the only actor in the pool. Minted sessions come from the sessions
   * registry. dispatchGates is false: attempts, dispatch_blocked, fix
   * rounds and takeover grace are the dispatcher's own breakers — "the
   * auto-dispatcher must not pick", never "no agent may claim" — so a
   * human-led session still takes an item the dispatcher gave up on or
   * was told to skip.
   */
  private claimAdmissionView(
    it: IndexedItem,
    session: Session,
  ): { actor: KernelActor; ctx: AdmissionContext } {
    const actor = actorOfSession(session);
    // the machine's run.exclude_domains is the actor's domain access on
    // this machine — the same access dispatch stamps on each run-command
    // actor, so a refused pick stays refused for a claim
    const runCfg = RunConfig.parse(loadMachineConfig(this.home).run ?? {});
    if (runCfg.exclude_domains?.length) actor.exclude_domains = runCfg.exclude_domains;
    return {
      actor,
      ctx: {
        machine: this.wsr.store.machine,
        actors: [actor],
        clock: this.clock,
        maxAttempts: this.wsr.ws.config.max_attempts,
        fixRounds: runCfg.fix_rounds,
        fixes: new Map(),
        mintedSessions: { has: (id) => this.sessions.isDispatchMinted(id) },
        isLive: (id) => this.sessions.isLive(id),
        takeoverGraceMs: 0,
        // dispatch-only breakers stay the dispatcher's — the claim gate
        // shares the actor checks (domain access, tier, reviewer model,
        // resource) only
        dispatchGates: false,
        reviewModels: this.wsr.ws.config.review_models,
        // TE-0273 / B6: the same shared-resource admission, the item's own
        // allocation excluded — identical to the dispatcher's resourceCheck
        resourceCheck: (id) => this.index.resourceAdmission(it.meta, id),
        waitState: (ref) => this.waitState(ref),
      },
    };
  }

  /** Git stdout, or undefined when the probe cannot answer. */
  private gitProbe(repo: string, args: string[]): string | undefined {
    try {
      return execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return undefined;
    }
  }

  /** The base ref a te/<ID> branch must reach — configured first, then the repo's usual default. */
  private waitBaseRef(repoName: string, repo: string): string | undefined {
    const res = this.wsr.ws.resources.get(repoName);
    const configured = res?.config.kind === "git" ? res.config.base : undefined;
    const remoteHead = this.gitProbe(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    const current = this.gitProbe(repo, ["branch", "--show-current"]);
    const candidates = [
      configured,
      "master",
      "main",
      remoteHead,
      current && !current.startsWith("te/") ? current : undefined,
    ].filter((x): x is string => !!x);
    for (const candidate of [...new Set(candidates)]) {
      if (this.gitProbe(repo, ["rev-parse", "--verify", candidate]) !== undefined) return candidate;
    }
    return undefined;
  }

  /** The item's newest te/<ID> work branch — older attempt branches never hold admission. */
  private waitBranches(repo: string, id: string): string[] {
    const out = this.gitProbe(repo, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)",
      "refs/heads/te/",
    ]);
    const branches = (out ?? "")
      .split("\n")
      .map((x) => x.trim())
      .filter((b) => b === `te/${id}` || b.startsWith(`te/${id}-`));
    return branches.slice(0, 1);
  }

  /** The repos an item's work can carry branches in — git targets plus the repo part of Touches. */
  private waitReposOf(it: IndexedItem): string[] {
    const repos = new Set<string>();
    for (const raw of it.meta.targets ?? []) {
      try {
        const t = parseTargetRef(raw);
        if (this.wsr.ws.resources.get(t.resource)?.config.kind === "git") repos.add(t.resource);
      } catch {
        /* a bad target already has its own validation finding */
      }
    }
    for (const entry of it.meta.touches ?? []) {
      const cut = entry.indexOf(":");
      const repo = (cut >= 0 ? entry.slice(0, cut) : "").trim();
      if (repo) repos.add(repo);
    }
    return [...repos];
  }

  /**
   * TE-0483: is every te/<ID> branch of a done item contained in its base?
   * A missing repo or base answers not-merged — admission must fail closed,
   * never guess that work landed.
   */
  private waitMerged(it: IndexedItem): { merged: boolean; detail?: string } {
    const repos = this.waitReposOf(it);
    if (!repos.length) return { merged: true };
    const unmerged: string[] = [];
    const unknown: string[] = [];
    for (const repoName of repos) {
      const repo = resolveRepoDir(this.wsr.ws, repoName, undefined, this.home);
      if (!repo || !existsSync(join(repo, ".git"))) {
        unknown.push(`${repoName} (repo not here)`);
        continue;
      }
      const base = this.waitBaseRef(repoName, repo);
      if (!base) {
        unknown.push(`${repoName} (no base branch)`);
        continue;
      }
      for (const branch of this.waitBranches(repo, it.meta.id)) {
        const count = this.gitProbe(repo, ["rev-list", "--count", `${base}..${branch}`]);
        const n = count === undefined ? Number.NaN : Number(count);
        if (!Number.isFinite(n)) unknown.push(`${repoName}:${branch} (cannot compare)`);
        else if (n > 0) unmerged.push(`${repoName}:${branch}`);
      }
    }
    if (unmerged.length) return { merged: false, detail: `branch not merged: ${unmerged.join(", ")}` };
    if (unknown.length) return { merged: false, detail: `merge state unknown: ${unknown.join(", ")}` };
    return { merged: true };
  }

  /**
   * TE-0590: the files each of the item's claim worktrees changed — the
   * uncommitted paths of `git status` plus the files the worktree's branch
   * carries over its base (`base...HEAD`). Read-only git probes; a path
   * that is gone, remote (host:path) or not a git repo contributes nothing.
   */
  branchChangedFiles(it: IndexedItem): { resource: string; branch?: string; files: string[] }[] {
    const out: { resource: string; branch?: string; files: string[] }[] = [];
    for (const [resource, dir] of Object.entries(it.claim?.paths ?? {})) {
      if (!dir || dir.includes(":")) continue;
      if (!existsSync(join(dir, ".git"))) continue;
      const files = new Set<string>();
      const status = this.gitProbe(dir, ["status", "--porcelain", "--untracked-files=all"]);
      for (const line of (status ?? "").split("\n")) {
        if (!line.trim()) continue;
        const path = line.slice(3);
        const arrow = path.indexOf(" -> ");
        const name = (arrow >= 0 ? path.slice(arrow + 4) : path).replace(/^"|"$/g, "");
        if (name) files.add(name);
      }
      const branch = this.gitProbe(dir, ["branch", "--show-current"]) || undefined;
      const base = this.waitBaseRef(resource, dir);
      if (base) {
        const diff = this.gitProbe(dir, ["diff", "--name-only", `${base}...HEAD`]);
        for (const name of (diff ?? "").split("\n")) {
          if (name.trim()) files.add(name.trim());
        }
      }
      out.push({
        resource,
        ...(branch ? { branch } : {}),
        files: [...files].sort().slice(0, 100),
      });
    }
    return out;
  }

  /** TE-0483: the live admission answer for one waited-on item id. */
  waitState(ref: string): WaitState {
    let id: string;
    try {
      id = normalizeWaitId(ref);
    } catch {
      return { done: false, merged: false, detail: "bad item id" };
    }
    const it = this.index.get(id);
    if (!it) return { done: false, merged: false, detail: "unknown item" };
    if (it.meta.status !== DONE_STATUS) {
      return { done: false, merged: false, detail: `status ${it.meta.status}` };
    }
    const merged = this.waitMerged(it);
    return { done: true, merged: merged.merged, ...(merged.detail ? { detail: merged.detail } : {}) };
  }

  /**
   * TE-0386 / K4: the claim gate runs the same admit() the dispatcher
   * runs — same item, same actor, same answer. A refusal becomes a
   * ClaimRefusedError carrying the reason the board shows.
   */
  private assertAdmission(it: IndexedItem, session: Session): void {
    const mode = this.claimMode(it);
    if (!mode) return;
    // TE-0799: an effective min_tier binds the claim itself — a declared
    // tier below it refuses naming the policy's source and the tier; a
    // session with no declared tier refuses with a declare-a-tier hint.
    // Untiered sessions stay unlimited only while no policy sets min_tier.
    const policy = this.dispatchItemPolicy(it);
    const minTier = policy.min_tier;
    if (minTier) {
      const source = minTier.sources.map((s) => `${s.kind} ${s.name}`).join(", ");
      if (session.tier === undefined) {
        throw new ClaimRefusedError(
          `policy ${source} sets min_tier ${minTier.value} — this session declares no tier; declare one to claim`,
        ).withNext(`query {status:"${READY_STATUS}"}`);
      }
      if (tierRank(session.tier) < tierRank(minTier.value)) {
        throw new ClaimRefusedError(
          `policy ${source} sets min_tier ${minTier.value} — declared tier ${session.tier} is below it`,
        ).withNext(`query {status:"${READY_STATUS}"}`);
      }
    }
    const { actor, ctx } = this.claimAdmissionView(it, session);
    const a = admit(this.claimRunItem(it, policy), actor, mode, ctx);
    if (!a.ok) {
      throw new ClaimRefusedError(a.reasons.join("; ")).withNext(`query {status:"${READY_STATUS}"}`);
    }
  }

  async claim(
    id: string,
    session: Session,
  ): Promise<{
    claim: Claim;
    version: number;
    resumed: Array<{ resource: string; branch: string }>;
    overlap: { id: string; paths: string[] }[];
    /** sync:auto — why the claim commit is still local only */
    warn?: string;
  }> {
    let it = this.item(id);
    if (isContainerType(it.meta.type)) {
      throw new ClaimRefusedError("epics are plans — claim their tasks").withNext(
        `query {status:"${READY_STATUS}"}`,
      );
    }
    if (it.meta.type === IDEA_TYPE) {
      throw new ClaimRefusedError("ideas are sources — plan from them").withNext(
        "propose — tasks naming the idea in relates",
      );
    }
    if (it.meta.type === DISCUSSION_TYPE) {
      throw new ClaimRefusedError(
        "discussions are never claimed — a saved chat is a source; plan from it",
      ).withNext("propose — tasks naming the discussion in relates");
    }
    this.assertClaimable(it, session);
    this.assertAdmission(it, session);
    const now = this.clock.iso();
    const claim: Claim = {
      item: id,
      holder: session.id,
      actor: "agent",
      machine: session.machine,
      targets: it.meta.targets,
      claimed_at: now,
      last_seen: now,
      paths: await plannedPaths(this.wsr.ws, id, it.meta.targets),
      ...(session.tier ? { tier: session.tier } : {}),
      // TE-0346: the holder's declared model survives the session — the
      // auto-release sweep reads it to tell the submitter's claim from a
      // dead foreign one on an in-review item
      ...(session.model ? { model: session.model } : {}),
    };
    // SY-0001: shrink the double-claim race — fetch plans repo and check
    // remote claims before writing ours (manual sync mode). In auto mode
    // the hook pulls instead (DE-0299): re-read the item after it — remote
    // claims and edits now sit in the index and the checks below must see
    // them, not what the agent had in hand.
    await checkRemoteClaims(this.wsr, claim);
    it = this.item(id);
    this.assertClaimable(it, session);
    this.assertAdmission(it, session);
    claim.targets = it.meta.targets;
    claim.paths = await plannedPaths(this.wsr.ws, id, it.meta.targets);
    // TE-0794: an item whose Apps are all outside the session focus warns
    // — a locked focus refuses. A no-App or cross-cutting item, and a
    // focus with no Apps, never trigger it.
    const focusApps = this.focusAppIdSet(session);
    const itemApps = this.resolvedAppIds(it);
    const allOutside =
      focusApps !== undefined &&
      itemApps.length > 0 &&
      itemApps.every((a) => !focusApps.has(a.toLowerCase()));
    const focusWarn = this.focusOutside(
      session,
      allOutside ? [`item ${id} Apps ${itemApps.join(", ")}`] : [],
      (line) => new ClaimRefusedError(line),
    );
    // TE-0606 / RL2: the claim records the rules the brief serves this
    // session — id, version, text and see: — so the review brief can mark
    // what changed since the claim. The claim file is the claim event's
    // record; a claim with no matching rules carries no rules key.
    const servedRules = await this.rulesForItem(it, session);
    if (servedRules.length) {
      (claim as Claim & { rules?: ClaimServedRule[] }).rules = servedRules.map((r) => ({
        id: r.id,
        version: r.version,
        text: r.text,
        ...(r.see !== undefined ? { see: r.see } : {}),
        ...(r.check !== undefined ? { check: r.check } : {}),
        ...(r.quiet === true ? { quiet: true } : {}),
      }));
    }
    const roots = resourceRoots(this.wsr.ws);
    const overlapCheck = this.overlapGuard(it.meta, roots, id);
    const r = await this.store.perform(
      id,
      it.meta.version,
      this.actorFor(session),
      { type: "claim", claim },
      {
        depsDone: this.depsDone(it),
        guard: async () => {
          this.dispatchCapGuard(session, id);
          this.assertAdmission(this.item(id), session);
          overlapCheck();
          await this.touchHoldGuard(it);
        },
        holderAway: () => this.holderAway(this.item(id)),
        planHold: () => this.index.get(id)?.paused_by,
        planHoldStatus: () => this.index.get(id)?.paused_status,
      },
    );
    // worktrees/snapshots come after the committed claim; failure → release
    let resumed: Array<{ resource: string; branch: string }> = [];
    try {
      resumed = (await setupWork(this.wsr.ws, id, claim, this.home)).resumed;
    } catch (e) {
      await this.release(id, session, `setup failed: ${(e as Error).message}`).catch(() => {});
      throw e;
    }
    for (const res of resumed) {
      await this.store.annotate(id, {
        heading: "Log",
        lines: [`- resumed prior work on branch ${res.branch} (@${res.resource})`],
      });
    }
    // GL-0326: warn when the claimed item's Touches paths overlap another
    // open item's — advisory only, the claim already stands
    const overlap = await this.touchOverlaps(id);
    // DE-0299 sync:auto — publish the claim commit so the other machines see
    // it within seconds. A failed push never breaks the claim: it is marked
    // unsynced like a manual-mode offline claim and the next push carries it.
    let warn: string | undefined;
    if (!claim.unsynced) {
      const push = await pushPlansAuto(this.wsr);
      if (!push.pushed && push.reason) {
        await this.store.markClaimUnsynced(id, claim).catch(() => {});
        claim.unsynced = true;
        warn = `claim kept local — ${push.reason}`;
      }
    }
    if (focusWarn) warn = warn === undefined ? focusWarn : `${warn}; ${focusWarn}`;
    // TE-0793: a claim pins the session's focus to the item's resolved
    // Apps when it has none — a session spawned for a claim starts inside
    // its area. An existing focus (agent-set or locked) is never touched.
    if (!session.focus) {
      this.sessions.setFocus(
        session.id,
        { workspace: this.wsr.ws.name, apps: it.resolved_apps ?? [] },
        session.id,
      );
    }
    return { claim, version: r.meta.version, resumed, overlap, warn };
  }

  /**
   * TE-0206 hard cap: in_progress claims on this machine that are live
   * capacity — holder session live AND last_seen fresher than
   * live_claim_window. Adoption alone never refreshes last_seen.
   */
  liveInProgressClaims(now = this.clock.now()): Claim[] {
    const machine = this.wsr.store.machine;
    const windowMs = parseDuration(this.wsr.ws.config.live_claim_window);
    return [...this.index.claims.values()].filter(
      (c) =>
        this.index.items.get(c.item)?.meta.status === PROGRESS_STATUS &&
        this.sessions.claimIsLiveCapacity(c, machine, windowMs, now),
    );
  }

  /**
   * TE-0206 hard cap: a claim from a dispatch-minted session that would push
   * live in-progress claims to or past max_issues is refused. Manual and
   * human claims are never refused — an existing overrun only pauses
   * dispatch starts. Runs inside the store's serialized guard.
   */
  private dispatchCapGuard(session: Session, itemId: string): void {
    if (!this.sessions.isDispatchMinted(session.id)) return;
    const max = effectiveDispatchMaxIssues(
      this.wsr.ws.config.dispatch,
      this.home,
      this.wsr.ws.name,
    );
    const live = this.liveInProgressClaims().length;
    if (live >= max) {
      // TE-0484: the claim of a --now run is the one deliberate overrun —
      // it is admitted; every other dispatch claim is still refused here
      if (dispatchNowRunItems(this.home, this.wsr.ws.name).has(itemId)) return;
      throw new ClaimRefusedError(
        `dispatch cap: ${live} live in-progress claim(s) on ${this.wsr.store.machine} meets max_issues ${max} — a dispatch session may not claim past the cap`,
      ).withNext("bye — the cap frees when a claim does");
    }
  }

  /** Overlap and resource-admission checks that run inside the store's serialized write queue. */
  private overlapGuard(
    meta: ItemMeta,
    roots = resourceRoots(this.wsr.ws),
    except_item?: string,
  ) {
    return () => {
      for (const c of this.index.claims.values()) {
        if (c.conflicted) continue;
        if (c.item === except_item) continue; // an item's own claim can't conflict with it (takeover)
        const o = targetsOverlap(meta.targets, c.targets, roots);
        if (o.overlap) {
          throw new ClaimRefusedError(
            `target ${o.via?.[0]} overlaps claim on ${c.item} held by ${c.holder} on ${c.machine} — release on ${c.machine} or by the human here`,
            c.holder,
            c.machine,
            o.via?.[0],
          ).withNext(`query {status:"${READY_STATUS}"}`);
        }
      }
      // TE-0273 / B6: a live claim on the named resource leaves no free slot
      const admission = this.index.resourceAdmission(meta, except_item);
      if (!admission.ok) {
        throw new ClaimRefusedError(admission.reason ?? "resource at capacity").withNext(
          `query {status:"${READY_STATUS}"}`,
        );
      }
    };
  }

  async release(id: string, actor: Session | "human", note?: string) {
    const it = this.item(id);
    const claim = it.claim;
    // TE-0368: a human release on an advised item records its outcome
    const rec = actor === "human" ? await this.adviceFor(it.meta.id) : undefined;
    const r = await this.store.perform(id, it.meta.version, this.actorFor(actor), {
      type: "release",
      note,
    });
    if (rec) await this.recordAdviceOutcome(it, rec, "release");
    if (claim) {
      await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
    }
    // refresh our view of other machines' claims — the release itself only
    // reaches them when the human pushes, but a fetch keeps the next claim's
    // remote check current
    if (this.wsr.ws.config.sync === "manual") await fetchPlansRepo(this.wsr.ws.plansDir);
    return r;
  }

  /**
   * The holder's actor liveness state (TE-0385 / K4): the one derived
   * value over the session's heartbeat observation (TE-0311) and the
   * effective max_age — the registry's idle bound, declared as
   * holder_liveness in the pack. Computed from the Clock, never stored.
   */
  private holderState(holder: string): Liveness {
    return this.sessions.actorState(holder);
  }

  /**
   * The item's claim holder can't act from this daemon: the claim lives on
   * another machine, or its local session is no longer live. Human claims
   * never count — the human acts through any machine's UI.
   */
  private holderAway(it: IndexedItem): boolean {
    const c = it.claim;
    if (!c || c.actor === "human") return false;
    return c.machine !== this.wsr.store.machine || this.holderState(c.holder) !== "live";
  }

  /**
   * The claim's holder session ended on this machine — the item strands
   * (in_progress) until a session takes it over (claim) or the human
   * releases it. Surfaced as `dead` on API claims and a `dead_claim`
   * finding.
   */
  claimDead(c: Claim): boolean {
    return (
      c.actor === "agent" &&
      c.machine === this.wsr.store.machine &&
      this.holderState(c.holder) !== "live"
    );
  }

  private assertLiveClaim(it: IndexedItem): void {
    if (it.claim?.conflicted) {
      throw new ClaimRefusedError(
        `claim on ${it.meta.id} lost a sync conflict — stop work and release (see inbox)`,
        it.claim.holder,
        it.claim.machine,
      ).withNext(`release ${it.meta.id}`);
    }
  }

  async log(id: string, session: Session, note: string) {
    const it = this.item(id);
    this.assertLiveClaim(it);
    return this.store.perform(
      id,
      it.meta.version,
      this.actorFor(session),
      {
        type: "log",
        note,
      },
      {
        // persist last_seen inside the write queue + the same commit
        touchClaim: this.sessions.shouldTouchClaim(id),
      },
    );
  }

  async ask(
    id: string,
    session: Session,
    text: string,
    options?: string[],
    to?: "peer",
    context?: string,
    waits_on?: string[],
    wait_option?: string,
  ) {
    const it = this.item(id);
    this.assertLiveClaim(it);
    const warnings = [wordLimitWarn("question", text, true)].filter((w): w is string => !!w);
    const waitsOn = normalizeWaitsOn(waits_on);
    if (waitsOn && to === "peer") {
      throw new ValidationError("waits_on needs a human answer — do not use it with to=peer");
    }
    for (const dep of waitsOn ?? []) {
      if (!this.index.get(dep)) throw new NotFoundError(`waits_on item ${dep} not found`);
    }
    const waitOption = wait_option?.trim() || undefined;
    if (waitOption && options?.length && !options.includes(waitOption)) {
      throw new ValidationError("wait_option must be one of the question options");
    }
    const question = {
      text,
      options,
      ...(context !== undefined ? { context } : {}),
      asked_by: session.id,
      asked_at: this.clock.iso(),
    };
    const r = await this.store.perform(id, it.meta.version, this.actorFor(session), {
      type: "ask",
      question,
      to,
    });
    // The state machine owns the status move; the passthrough field rides in
    // a daemon annotation so the wait survives a restart before the answer.
    if (waitsOn) {
      await this.store.annotate(id, {
        heading: "Log",
        lines: [`- ${this.clock.iso()} ${session.id} registered a wait on ${waitsOn.join(", ")}`],
        metaPatch: { waits_on: waitsOn, wait_option: waitOption },
        actor: this.actorFor(session),
      });
    }
    return { ...r, warnings };
  }

  /**
   * TE-0285 (T1): queue a message for an item's holder. actor "human" →
   * from 'human'; a Session may only relay the human's words — `relay`
   * carries the human's request and the record reads
   * 'relayed by <session> for the human'. No holder → the message stays
   * queued for the next claimer.
   */
  async tell(
    id: string,
    actor: Session | "human",
    text: string,
    opts: { priority?: "normal" | "urgent"; relay?: string } = {},
  ): Promise<Message> {
    const it = this.item(id);
    const t = text.trim();
    if (!t) throw new ValidationError("tell needs a non-empty text");
    let from: string;
    if (actor === "human") {
      from = "human";
    } else {
      if (!opts.relay?.trim()) {
        throw new ForbiddenError(
          "an agent may only relay the human's words — pass the human's request in 'relay'",
        );
      }
      from = `relayed by ${actor.id} for the human`;
    }
    const holder = it.claim && it.claim.actor === "agent" ? it.claim.holder : undefined;
    return this.store.tellMessage(
      {
        item: it.meta.id,
        ...(holder ? { session: holder } : {}),
        text: t,
        priority: messagePriority(t, opts.priority),
        from,
      },
      this.actorFor(actor),
    );
  }

  /** TE-0285 (T1): the calling session's queued mail — marks each delivered with `via`. */
  mail(session: Session, via: MailVia): Promise<Message[]> {
    return this.store.deliverMessages(session, via);
  }

  /** TE-0285 (T1): the session a message was delivered to answers it. */
  ack(mid: string, session: Session, reply: string): Promise<Message> {
    const r = reply.trim();
    if (!r) throw new ValidationError("ack needs a reply text");
    return this.store.ackMessage(mid.toUpperCase(), session, r);
  }

  /** The item's message list — every machine's stream folded (item page). */
  async messagesOf(id: string): Promise<Message[]> {
    const it = this.item(id);
    return this.store.mailStore.list(it.meta.id);
  }

  /** unacked messages per holder session — the ops floor badge + row list. */
  async mailByHolder(): Promise<Map<string, Message[]>> {
    const claims = this.index.claims;
    const out = new Map<string, Message[]>();
    for (const m of await this.store.mailStore.list()) {
      if (m.state === "acked") continue;
      const holder = claims.get(m.item)?.holder;
      if (!holder) continue;
      out.set(holder, [...(out.get(holder) ?? []), m]);
    }
    return out;
  }

  // ---- advice records (TE-0362) -------------------------------------------

  /**
   * The newest advice record per item across every machine's dir. `at`
   * decides; a timestamp tie breaks on the machine name so every reader
   * folds the same record — read order never does.
   */
  private async adviceLatest(): Promise<Map<string, AdviceRecord>> {
    const dir = join(this.wsr.ws.plansDir, "advice");
    const out = new Map<string, AdviceRecord>();
    if (!existsSync(dir)) return out;
    for (const machine of await readdir(dir, { withFileTypes: true })) {
      if (!machine.isDirectory()) continue;
      for (const f of await readdir(join(dir, machine.name))) {
        if (!f.endsWith(".json")) continue;
        const rec = parseAdviceRecord(await readFile(join(dir, machine.name, f), "utf8"));
        if (!rec) continue;
        const prev = out.get(rec.item);
        if (!prev || rec.at > prev.at || (rec.at === prev.at && rec.machine > prev.machine)) {
          out.set(rec.item, rec);
        }
      }
    }
    return out;
  }

  /**
   * The item's current advice — the newest record across machines, or
   * undefined when none stands or the item's status/version moved since
   * the write. A stale record is skipped, never rewritten (SC-08).
   */
  async adviceFor(id: string): Promise<AdviceRecord | undefined> {
    const it = this.item(id);
    const rec = (await this.adviceLatest()).get(it.meta.id);
    if (!rec || rec.status !== it.meta.status || rec.version !== it.meta.version) return undefined;
    return rec;
  }

  /**
   * GET /api/advice: every current advice in the workspace, grouped by the
   * action it recommends — the human reads one list per decision kind.
   * TE-0427: pending-lesson recommendations fold into one `lessons` group
   * (each record keeps its own accept/merge/drop action); a settled
   * candidate's record is stale and drops out.
   */
  async adviceAll(): Promise<Record<string, AdviceRecord[]>> {
    const out: Record<string, AdviceRecord[]> = {};
    const latest = await this.adviceLatest();
    const pending = await pendingLessons(this.wsr.ws.plansDir);
    const open = new Map(pending.map((p) => [`lesson:${p.n}`, p]));
    const lessons: AdviceRecord[] = [];
    for (const id of [...latest.keys()].sort(compareIds)) {
      const rec = latest.get(id)!;
      if (parseLessonRef(rec.item) !== undefined) {
        // the served record carries the candidate's fields — the advice
        // page shows the lesson text and links its source item
        const p = open.get(rec.item);
        if (p) lessons.push({ ...rec, n: p.n, domain: p.domain, text: p.text, source: p.source });
        continue;
      }
      const it = this.index.get(id);
      if (!it || rec.status !== it.meta.status || rec.version !== it.meta.version) continue;
      (out[rec.action] ??= []).push(rec);
    }
    if (lessons.length) {
      lessons.sort(
        (a, b) => (parseLessonRef(a.item) ?? 0) - (parseLessonRef(b.item) ?? 0),
      );
      out["lessons"] = lessons;
    }
    // TE-0430: repeated lessons surface as a read-only `promote` group —
    // the records are the daemon's own suggestion, never stored advice, so
    // nothing settles them but the inbox's promote card.
    const promotes = await this.lessonPromotions();
    if (promotes.length) {
      out["promote"] = promotes.map((p) => ({
        item: p.ref,
        action: "promote",
        plain: "make a guideline from this lesson",
        reason: `the same lesson appeared ${p.sightings} times`,
        risk: "low" as const,
        by: "daemon",
        machine: this.wsr.store.machine,
        at: p.at,
        status: "",
        version: 0,
        n: p.n,
        domain: p.domain,
        text: p.text,
      }));
    }
    return out;
  }

  /**
   * TE-0363: every current advice keyed by item id — adviceLatest minus the
   * records the item's status or version moved past. One scan for the whole
   * inbox; adviceFor() is the single-item form of the same staleness pin.
   */
  async adviceCurrent(): Promise<Map<string, AdviceRecord>> {
    const out = new Map<string, AdviceRecord>();
    for (const [id, rec] of await this.adviceLatest()) {
      const it = this.index.get(id);
      if (it && rec.status === it.meta.status && rec.version === it.meta.version) out.set(id, rec);
    }
    return out;
  }

  /**
   * GET /api/advice/trust (TE-0368): the follow counts per advice type —
   * action, item type, tier, project, risk — derived by replaying the
   * `advice_outcome` events. Nothing is stored, so a daemon restart
   * changes nothing.
   */
  async adviceTrust() {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const { deriveAdviceTrust } = await import("../../core/metrics/metrics.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    return deriveAdviceTrust(r.events);
  }

  /**
   * Store the session's recommendation for an item. The action must be one
   * the state machine admits for the human right now — the call reads
   * `actions(id, "human")` and holds no list of its own; a non-admitted
   * action is refused with the admitted list. A session may not advise on
   * an item it submitted — the same model-keyed rule review uses. Writes
   * go through the store's queue: record file, one event, one plans commit.
   */
  async advise(
    session: Session,
    id: string,
    a: {
      action: string;
      plain: string;
      reason: string;
      risk: "low" | "medium" | "high";
      option?: string;
    },
  ): Promise<{ advice: AdviceRecord; warnings: string[] }> {
    // TE-0427: `lesson:<n>` advises on a pending lesson candidate, not an item
    const lessonN = parseLessonRef(id);
    if (lessonN !== undefined) return this.adviseLesson(session, lessonN, a);
    const it = this.item(id);
    const warnings = [
      wordLimitWarn("advise.plain", a.plain, true),
      wordLimitWarn("advise.reason", a.reason, true),
    ].filter((w): w is string => !!w);
    // the submitter may not advise on its own submission — review's rule:
    // model-keyed, falling back to the agent name on either side
    const nameOf = (s: string) => s.split("@")[0];
    const submitter = it.meta.submitted_model ?? (it.claim ? nameOf(it.claim.holder) : undefined);
    const advisor = session.model ?? nameOf(session.id);
    if (submitter && advisor === submitter) {
      throw new ForbiddenError(
        `advise: the advisor must be a different model — ${advisor} submitted this work`,
      );
    }
    const admitted = this.actions(it.meta.id, "human")
      .filter((x) => x.ok)
      .map((x) => x.action);
    if (!admitted.includes(a.action)) {
      throw new ForbiddenError(
        `advise: '${a.action}' is not admitted on ${it.meta.id} now — admitted: ${admitted.join(", ") || "none"}`,
      );
    }
    if (a.action === "answer" && !a.option?.trim()) {
      throw new TeError("USAGE", "advise: action 'answer' needs the picked option");
    }
    const machine = this.wsr.store.machine;
    const rec: AdviceRecord = {
      item: it.meta.id,
      action: a.action,
      plain: a.plain.trim(),
      reason: a.reason.trim(),
      risk: a.risk,
      ...(a.option?.trim() ? { option: a.option.trim() } : {}),
      by: session.id,
      ...(session.model ? { model: session.model } : {}),
      machine,
      at: this.clock.iso(),
      status: it.meta.status,
      version: it.meta.version,
    };
    const rel = adviceRelPath(machine, it.meta.id);
    await this.store.enqueue(async () => {
      const abs = join(this.wsr.ws.plansDir, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFileAtomic(abs, `${JSON.stringify(rec, null, 2)}\n`);
      const ev = await this.store.logEvent({
        ts: rec.at,
        actor: session.id,
        session: session.id,
        item: it.meta.id,
        action: "advise",
        note: `${rec.action} (${rec.risk}) — ${rec.plain.slice(0, 120)}`,
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        [rel, join("events", machine, eventFileName(ev.ts))],
        `te: advise ${it.meta.id} ${rec.action} by ${session.id}`,
      );
    });
    return { advice: rec, warnings };
  }

  /**
   * TE-0427: the session's recommendation for one pending lesson candidate —
   * `lesson:<n>` where n is the candidate's number in the inbox list. The
   * action is `accept` (keep it as its own line), `merge` (fold it into an
   * existing line — `option` names the target `#domain:<line>` or just the
   * line number inside the candidate's domain) or `drop`. The record lands
   * beside the item advice at advice/<machine>/lesson-<n>.json and stays
   * current while the candidate is open; a settle drops it from the fold.
   * The human stays the gate — the recommendation changes nothing by itself.
   */
  async adviseLesson(
    session: Session,
    n: number,
    a: {
      action: string;
      plain: string;
      reason: string;
      risk: "low" | "medium" | "high";
      option?: string;
    },
  ): Promise<{ advice: AdviceRecord; warnings: string[] }> {
    const plansDir = this.wsr.ws.plansDir;
    const p = await pendingLesson(plansDir, n);
    if (!p) throw new NotFoundError(`no pending lesson #${n}`);
    const warnings = [
      wordLimitWarn("advise.plain", a.plain, true),
      wordLimitWarn("advise.reason", a.reason, true),
    ].filter((w): w is string => !!w);
    // the candidate's author may not advise on it — the same model-keyed
    // rule as for submissions: the offering session's model when the daemon
    // still knows it, its agent name otherwise
    const nameOf = (s: string) => s.split("@")[0];
    const offerer = this.sessions.get(p.by)?.model ?? nameOf(p.by);
    const advisor = session.model ?? nameOf(session.id);
    if (offerer === advisor) {
      throw new ForbiddenError(
        `advise: the advisor must be a different model — ${advisor} offered this lesson`,
      );
    }
    if (!LESSON_ADVICE_ACTIONS.includes(a.action as (typeof LESSON_ADVICE_ACTIONS)[number])) {
      throw new ForbiddenError(
        `advise: '${a.action}' is not admitted on lesson:${n} — admitted: ${LESSON_ADVICE_ACTIONS.join(", ")}`,
      );
    }
    // a merge names the existing lesson line it folds into — resolve it now
    // so a bad target never reaches the human's batch click
    let option: string | undefined;
    if (a.action === "merge") {
      const target = parseLessonLineRef(a.option, p.domain);
      if (!target) {
        throw new TeError(
          "USAGE",
          "advise: action 'merge' needs the target line — option '#<domain>:<line>' or '<line>'",
        );
      }
      if (target.line > (await readLessons(plansDir, target.domain)).length) {
        throw new ValidationError(
          `advise: merge target #${target.domain}:${target.line} — no such lesson line`,
        );
      }
      option = `#${target.domain}:${target.line}`;
    }
    const machine = this.wsr.store.machine;
    const rec: AdviceRecord = {
      item: `lesson:${n}`,
      action: a.action,
      plain: a.plain.trim(),
      reason: a.reason.trim(),
      risk: a.risk,
      ...(option ? { option } : {}),
      by: session.id,
      ...(session.model ? { model: session.model } : {}),
      machine,
      at: this.clock.iso(),
      status: "open",
      version: 0,
    };
    const rel = adviceRelPath(machine, `lesson-${n}`);
    await this.store.enqueue(async () => {
      const abs = join(this.wsr.ws.plansDir, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFileAtomic(abs, `${JSON.stringify(rec, null, 2)}\n`);
      const ev = await this.store.logEvent({
        ts: rec.at,
        actor: session.id,
        session: session.id,
        ...(p.source ? { item: p.source } : {}),
        action: "advise",
        note: `lesson:${n} ${rec.action} (${rec.risk}) — ${rec.plain.slice(0, 120)}`,
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        [rel, join("events", machine, eventFileName(ev.ts))],
        `te: advise lesson:${n} ${rec.action} by ${session.id}`,
      );
    });
    return { advice: rec, warnings };
  }

  /** A peer session answers a `to: "peer"` question — the item stays with its holder (GL-0324). */
  async answerPeer(id: string, session: Session, answer: string) {
    const it = this.item(id);
    return this.store.perform(id, it.meta.version, this.actorFor(session), {
      type: "answer_peer",
      answer,
    });
  }

  /**
   * Daemon sweep (GL-0324): a `to: "peer"` question unanswered for longer
   * than peer_answer_after becomes a normal human question → waiting.
   */
  async peerAnswerSweep(now = new Date(this.clock.now())): Promise<string[]> {
    const after = parseDuration(this.wsr.ws.config.peer_answer_after);
    const moved: string[] = [];
    for (const it of this.index.items.values()) {
      const q = it.meta.question;
      if (!q || q.to !== "peer" || it.meta.status !== PROGRESS_STATUS) continue;
      if (now.getTime() - new Date(q.asked_at).getTime() < after) continue;
      try {
        await this.daemonPerform(it.meta.id, this.item(it.meta.id).meta.version, {
          type: "peer_timeout",
        });
        moved.push(it.meta.id);
      } catch {
        // one failing item must not stall the sweep
      }
    }
    // TE-0775: pending lesson proposals past lesson_pending_expire_days
    // expire on the same sweep — they leave the inbox, keep their reason
    // and time in the store, and revive through te memory revive
    await sweepPendingLessons(this.wsr, this.clock);
    return moved;
  }

  /** Open peer questions a session may answer — other sessions, same or higher tier. */
  peerQuestionsFor(session?: Session): IndexedItem[] {
    return [...this.index.items.values()].filter((i) => {
      const q = i.meta.question;
      if (!q || q.to !== "peer" || i.meta.status !== PROGRESS_STATUS) return false;
      if (session && q.asked_by === session.id) return false;
      return tierRank(session?.tier ?? "standard") >= tierRank(q.peer_tier ?? "standard");
    });
  }

  /**
   * TE-0552: submit commit evidence must land as `- commit repo@sha` —
   * evidenceCommits skips bare-sha lines, so accept could never find the
   * work merged. A bare sha resolves against the repos the item names
   * (Touches + targets); zero or several hits refuse and name the format.
   */
  private async normalizeCommitEvidence(
    id: string,
    it: IndexedItem,
    commits: string[],
  ): Promise<string[]> {
    const repos: { resource: string; dir: string }[] = [];
    for (const name of await this.mergeRepoNames(it)) {
      const dir = this.repoDir(name);
      if (dir && (await isRepo(dir))) repos.push({ resource: name, dir });
    }
    const out: string[] = [];
    for (const raw of commits) {
      const c = raw.trim();
      if (!c) continue;
      const tagged = /^(\S+@)([0-9a-fA-F]{7,40})\b([\s\S]*)$/.exec(c);
      if (tagged) {
        // TE-0613: a tagged repo@sha is not trusted — when the named repo
        // has a local checkout, every cited sha (the head plus `+ sha`
        // extras) must rev-parse there, or accept later finds no work.
        const repoName = tagged[1].slice(0, -1);
        const dir = this.repoDir(repoName);
        if (dir && (await isRepo(dir))) {
          const shas = [
            tagged[2].toLowerCase(),
            ...[...tagged[3].matchAll(/\+\s*([0-9a-fA-F]{7,40})\b/g)].map((m) =>
              m[1].toLowerCase(),
            ),
          ];
          for (const sha of shas) {
            // `rev-parse --verify` alone accepts any well-formed hex — the
            // `^{commit}` peel makes git resolve the object, so a sha the
            // repo does not hold fails here instead of at accept.
            const found = await revParse(dir, `${sha}^{commit}`).then(
              () => true,
              () => false,
            );
            if (!found) {
              throw new ValidationError(
                `submit: commit ${repoName}@${sha} is not in ${repoName} — check the sha`,
              ).withNext(`submit ${id} {commits: ["${repoName}@<sha>"]}`);
            }
          }
        }
        out.push(`${tagged[1]}${tagged[2].toLowerCase()}${tagged[3]}`);
        continue;
      }
      const bare = /^([0-9a-fA-F]{7,40})\b([\s\S]*)$/.exec(c);
      if (!bare) {
        // not commit-shaped — written verbatim; evidenceCommits skips it,
        // same as before TE-0552
        out.push(c);
        continue;
      }
      const sha = bare[1].toLowerCase();
      const hits: string[] = [];
      for (const r of repos) {
        // `^{commit}` peel: plain `rev-parse --verify` accepts any
        // well-formed hex, object or not (TE-0613)
        const found = await revParse(r.dir, `${sha}^{commit}`).then(
          () => true,
          () => false,
        );
        if (found) hits.push(r.resource);
      }
      if (hits.length !== 1) {
        throw new ValidationError(
          hits.length === 0
            ? `submit: commit ${sha} is in none of this item's repos — pass repo@sha`
            : `submit: commit ${sha} is in several repos (${hits.join(", ")}) — pass repo@sha to say which`,
        ).withNext(`submit ${id} {commits: ["<repo>@${sha}>"]}`);
      }
      out.push(`${hits[0]}@${sha}${bare[2] ?? ""}`);
    }
    return out;
  }

  async submit(
    id: string,
    session: Session,
    evidence?: {
      commits?: string[];
      tests?: string;
      /** TE-0178: the one short line for the human — required (what+how+notes
       * fold into it for one release) */
      summary?: string;
      notes?: string;
      /** required on heavy-tier items (TE-0178) */
      walkthrough?: string;
      /** one-release compat (TE-0178): folds into summary */
      what?: string;
      /** one-release compat (TE-0178): folds into summary */
      how?: string;
      cost?: SubmitCost;
      finding_states?: Array<{ finding: number; state: FindingState; reason?: string }>;
      provides?: string[];
      /** TE-0183: files outside Touches the commit carries — at most
       * extra_touches_max (default 2), each judged by the human at
       * acceptance; they must not sit inside another live claim */
      extra_touches?: string[];
      /** why the outside-scope files belong in this change — required
       * with extra_touches */
      extra_touches_reason?: string;
      /** GL-0349: skip the checks gate — the reason is stored and the
       * ok review on this submission becomes needs_human */
      unverified_reason?: string;
      /**
       * TE-0406: the lessons that helped — `#domain:n` for the `- ` line
       * or the lesson text. Each use moves the lesson's confirm date; an
       * entry that matches nothing lands in warnings, never a refusal.
       */
      lessons_used?: string[];
    },
  ) {
    const it = this.item(id);
    this.assertLiveClaim(it);
    // TE-0183: one or two files outside Touches, declared with a reason —
    // a path locked by another live claim is refused
    const extra_touches = (evidence?.extra_touches ?? [])
      .map((p) => p.trim())
      .filter(Boolean);
    if (extra_touches.length) {
      const max = this.wsr.ws.config.extra_touches_max;
      if (extra_touches.length > max) {
        throw new ValidationError(
          `submit: extra_touches allows at most ${max} paths (extra_touches_max) — got ${extra_touches.length}; ask the human to widen Touches for more`,
        ).withNext(`ask ${id} {question}`);
      }
      if (!evidence?.extra_touches_reason?.trim()) {
        throw new ValidationError(
          "submit: extra_touches needs extra_touches_reason — one line on why the file is outside the task's Touches",
        ).withNext(`submit ${id}`);
      }
      const mine = parseTouches(`touches: ${extra_touches.join("; ")}`);
      for (const [oid, c] of this.index.claims) {
        if (oid === id || this.claimDead(c)) continue;
        const other = this.index.get(oid);
        if (!other) continue;
        const locked = touchesOverlap(mine, await this.touchesOf(other));
        if (locked.length) {
          throw new ValidationError(
            `submit: extra_touches overlaps ${oid}'s live claim (${locked.join(", ")}) — wait for it, or ask the human`,
          ).withNext(`ask ${id} {question}`);
        }
      }
    } else if (evidence?.extra_touches_reason?.trim()) {
      throw new ValidationError(
        "submit: extra_touches_reason without extra_touches paths",
      ).withNext(`submit ${id}`);
    }
    // TE-0552: commit evidence must land as `repo@sha` — a bare sha
    // resolves against the item's repos, an unresolvable one is refused
    const commits = evidence?.commits?.length
      ? await this.normalizeCommitEvidence(id, it, evidence.commits)
      : evidence?.commits;
    // GL-0349: an item with checks needs a passed verify result per check
    // at the current HEAD of its repo — unverified_reason is the way around
    const { checks } = await this.checksOf(it);
    if (checks.length && !evidence?.unverified_reason?.trim()) {
      const results = await this.verifyOf(it);
      const byName = new Map(results.map((r) => [r.check, r]));
      const verifyCmd = teCommand(`verify ${id}`, this.wsr.ws.config.name);
      const firstRes = it.meta.targets[0]
        ? parseTargetRef(it.meta.targets[0]).resource
        : undefined;
      for (const check of checks) {
        const r = byName.get(check.name);
        if (!r) {
          throw new InvalidTransitionError(
            `submit: check '${check.name}' has no verify result — run ${verifyCmd} (or give unverified_reason)`,
          ).withNext(verifyCmd);
        }
        if (!r.passed) {
          throw new InvalidTransitionError(
            `submit: check '${check.name}' did not pass (exit ${r.exit_code}) — fix it or give unverified_reason`,
          ).withNext(`${verifyCmd} — after the fix`);
        }
        const resource = check.repo ?? firstRes;
        const dir = resource
          ? (it.claim?.paths?.[resource] ??
            this.wsr.ws.resources.get(resource)?.path ??
            this.repoDir(resource))
          : undefined;
        if (dir && (await isRepo(dir))) {
          const head = await revParse(dir, "HEAD").catch(() => "");
          if (head && r.commit !== head) {
            throw new InvalidTransitionError(
              `submit: check '${check.name}' result is stale — it passed at ${r.commit.slice(0, 10) || "?"}, the repo is at ${head.slice(0, 10)} — run ${verifyCmd} again`,
            ).withNext(verifyCmd);
          }
        }
        // TE-0311 / K3: the result is an observed value — past the pack's
        // declared max_age it is stale even at the same commit. The reason
        // names the fault: age here, the commit above.
        const maxAge = observedMaxAgeMs(PACK, "verify");
        if (maxAge !== undefined) {
          const t = Date.parse(r.at);
          if (Number.isNaN(t)) {
            throw new InvalidTransitionError(
              `submit: check '${check.name}' result has no usable observation time — run ${verifyCmd} again`,
            ).withNext(verifyCmd);
          }
          if (this.clock.now() - t > maxAge) {
            const ageMin = Math.round((this.clock.now() - t) / 60_000);
            throw new InvalidTransitionError(
              `submit: check '${check.name}' result is stale — recorded ${ageMin}m ago (max_age ${observedSpec(PACK, "verify")!.max_age}) — run ${verifyCmd} again`,
            ).withNext(verifyCmd);
          }
        }
      }
    }
    // TE-0178: one short summary for the human — old-style what/how/notes
    // fold into it for one release; the notes Evidence line stays only
    // when an explicit summary is given
    const folded = [evidence?.what, evidence?.how, evidence?.notes]
      .map((t) => t?.trim())
      .filter(Boolean)
      .join("; ");
    const summary = evidence?.summary?.trim() || folded;
    if (!summary) {
      throw new TeError(
        "USAGE",
        "summary is required — one short line for the human (what+how accepted for one release)",
      ).withNext(`submit ${id} {summary}`);
    }
    // TE-0178: the walkthrough is required on heavy-tier work only
    if (it.meta.tier === "heavy" && !evidence?.walkthrough?.trim()) {
      throw new TeError("USAGE", "walkthrough is required on heavy tasks").withNext(
        `submit ${id} {walkthrough}`,
      );
    }
    // GF3: graphify blast-radius on the submitted diff — one warning line in
    // the reply and one ## Log line via evidence.impact_warning. A hint for
    // the reviewer; it never refuses the submit.
    const impactPayload = await this.graphifySubmitImpact(it, commits, extra_touches);
    const warnings = [
      wordLimitWarn("summary", summary),
      wordLimitWarn("what", evidence?.what),
      wordLimitWarn("how", evidence?.how),
      ...(commits?.length ? [] : ["no commits listed — name the commit(s) the work made"]),
      ...(impactPayload ? [`graphify impact: ${impactPayload}`] : []),
    ].filter((w): w is string => !!w);
    // TE-0178: tests auto-fill from the stored te verify results
    const tests =
      evidence?.tests?.trim() ||
      this.verifyOf(it)
        .filter((r) => r.passed)
        .map((r) => `${r.check} passed @${r.commit.slice(0, 10)}`)
        .join(", ") ||
      undefined;
    // RS-0006/7: attach the live-vs-snapshot diff for ssh/folder targets
    const diffs: string[] = [];
    const seen = new Set<string>();
    for (const t of it.claim?.targets ?? []) {
      const { resource } = parseTargetRef(t);
      if (seen.has(resource)) continue;
      seen.add(resource);
      const r = this.wsr.ws.resources.get(resource);
      if (!r || (r.config.kind !== "ssh" && r.config.kind !== "folder")) continue;
      const d = await snapshotDiff(this.wsr.ws, id, resource, this.home);
      if (d) diffs.push(`@${resource}: ${d}`);
    }
    // compat fields fold into the summary — what/how always, notes only
    // when it was folded (an explicit summary leaves notes in Evidence)
    const notesFolded = !evidence?.summary?.trim() && !!evidence?.notes?.trim();
    // TE-0406: lessons_used is a side effect of the submit, not evidence
    // data — it moves confirm dates after the transition lands
    const { lessons_used, ...evidenceForAction } = evidence ?? {};
    const base = {
      ...evidenceForAction,
      commits,
      summary,
      tests,
      what: undefined,
      how: undefined,
      notes: notesFolded ? undefined : evidence?.notes,
    };
    const ev = {
      ...(diffs.length
        ? { ...base, notes: [base.notes, diffs.join("\n")].filter(Boolean).join("\n") }
        : base),
      ...(impactPayload ? { impact_warning: impactPayload } : {}),
    };
    // TE-0358: the session's protocol meter flushes onto the submit event —
    // counts taken for a write that fails go back onto the meter
    const usage = this.sessions.takeProtocolUsage(session.id);
    try {
      const r = await this.store.perform(id, it.meta.version, this.actorFor(session), {
        type: "submit",
        evidence: ev,
        ...(usage ? { protocol: usage } : {}),
      });
      // TE-0406: the transition landed — the named lessons' confirm dates
      // move to now; an entry that matched nothing is a warning
      const lessonWarnings = (lessons_used ?? []).length
        ? (await this.confirmLessonsUsed(session, id, lessons_used!)).map(
            (e) => `lessons_used: no lesson matches '${e.slice(0, 60)}'`,
          )
        : [];
      return { ...r, warnings: [...warnings, ...lessonWarnings] };
    } catch (err) {
      if (usage) this.sessions.restoreProtocolUsage(session.id, usage);
      throw err;
    }
  }

  /**
   * TE-0873: apply the human's answer to one grouped reviewer conflict.
   * The same selection lands on every item in the group. For an agent
   * choice it names the configured command's actor tuple; for the personal
   * choice it records `kind: "human"`, which keeps every reviewer command
   * off the item. The write is an annotation, not a transition — the item
   * stays in review and the dispatcher's next tick reads the new meta.
   */
  async applyReviewerSelection(
    conflict: ReviewerConflict,
    choice: string,
  ): Promise<{ item_ids: string[]; selection: ReviewerSelection }> {
    const wanted = choice.trim().toLowerCase();
    const option = conflict.options.find((entry) => entry.id.toLowerCase() === wanted);
    if (!option) {
      const allowed = conflict.options.map((entry) => entry.id).join(", ");
      throw new ValidationError(`reviewer selection must be one of: ${allowed}`);
    }
    const at = this.clock.iso();
    const selection: ReviewerSelection =
      option.kind === "human"
        ? { kind: "human", by: "human", at }
        : {
            kind: "agent",
            agent: option.agent!,
            session_agent: `${option.agent}-${REVIEW_ACTION}`,
            ...(option.model ? { model: option.model } : {}),
            by: "human",
            at,
          };
    const line =
      option.kind === "human"
        ? `- ${at} human selected to review this item personally — no reviewer command starts for it`
        : `- ${at} human selected reviewer ${option.label} — this item may use that reviewer even when its model rules refuse it`;
    const item_ids: string[] = [];
    for (const entry of conflict.items) {
      const storedId = this.item(entry.id).meta.id;
      const meta = await this.store.annotate(storedId, {
        heading: "Log",
        lines: [line],
        metaPatch: { reviewer_selection: selection },
        actor: this.actorFor("human"),
      });
      if (isAutomaticItemBlock(meta.dispatch_blocked)) {
        await this.store.perform(storedId, meta.version, this.actorFor("human"), {
          type: "dispatch_unblock",
        });
      }
      item_ids.push(meta.id);
    }
    return { item_ids, selection };
  }

  /**
   * AI peer review of a submission: a second agent session (never the
   * holder) records verdict ok|issues + note. An `ok` is advisory — the
   * item stays `in_review` for the human. `issues` is the one send-back
   * path: a live local holder keeps the claim and fixes, a dead or
   * outgrown holder's claim goes to `ready` (branch kept), a holder on
   * another machine is left untouched, and at the issues cap the item
   * stays for the human. Find submissions with `query status=in_review`.
   */
  async review(
    id: string,
    session: Session,
    verdict: "ok" | "issues",
    note?: string,
    summary?: string,
    needsHuman?: boolean,
    report?: string,
    findings?: ReviewFinding[],
    askHuman?: AskHuman,
    answers?: { source: string; answer: string }[],
  ) {
    // TE-0178: every verdict needs a summary — anything the human must
    // decide on also needs the ask_human card (problem + recommendation)
    const warnings = [
      wordLimitWarn("summary", summary, true),
      ...(verdict === "ok" && !needsHuman ? [] : askHumanWarnings(askHuman, true)),
    ].filter((w): w is string => !!w);
    const it = this.item(id);
    // TE-0397 / K-f: the reviewer answers each inherited review_question —
    // the claim's governed_by pin named the rule; a missing answer is a
    // refusal that names the question text so the reviewer fixes and
    // retries
    const questions = this.inheritedQuestionsOf(it);
    if (questions.length) {
      const answered = new Map((answers ?? []).map((a) => [a.source, a.answer]));
      for (const q of questions) {
        const a = answered.get(q.source);
        if (a === undefined || !a.trim()) {
          throw new InvalidTransitionError(
            `cannot review ${id}: ${q.source} asks "${q.question}" — answer it with answers [{source, answer}]`,
          );
        }
      }
    }
    // TE-0247: one verdict per submission. A fresh submit clears
    // meta.ai_review, so a standing verdict belongs to the current
    // submission. The same session repeating an identical verdict is a
    // no-op; a changed verdict or changed review content records —
    // latest stands (D-0138).
    const prior = it.meta.ai_review;
    if (prior?.reviewed_by === session.id && prior.verdict === verdict) {
      const capped =
        verdict === "issues" &&
        (await this.aiBouncesSinceHumanTouch(id)) >= MAX_AI_BOUNCES;
      const flagHuman = !!needsHuman || capped || !!it.meta.unverified_reason;
      const identical =
        (prior.needs_human === true) === flagHuman &&
        prior.note === (note || undefined) &&
        prior.summary === (summary || undefined) &&
        prior.report === (report || undefined) &&
        JSON.stringify(prior.ask_human ?? null) === JSON.stringify(askHuman ?? null) &&
        JSON.stringify(it.meta.findings?.length ? it.meta.findings : null) ===
          JSON.stringify(findings?.length ? findings : null) &&
        JSON.stringify(prior.answers?.length ? prior.answers : null) ===
          JSON.stringify(answers?.length ? answers : null);
      if (identical)
        return { meta: it.meta, effects: [], external: [], events: [], warnings };
    }
    const claim = it.claim;
    // TE-0358: the reviewer's protocol meter flushes onto the review event
    const usage = this.sessions.takeProtocolUsage(session.id);
    let r;
    try {
      r = await this.store.perform(
        id,
        it.meta.version,
        this.actorFor(session),
        { type: REVIEW_ACTION, verdict, note, summary, needs_human: needsHuman, report, findings, ask_human: askHuman, answers, ...(usage ? { protocol: usage } : {}) },
        {
          ...(verdict === "issues"
            ? { priorBounces: () => this.aiBouncesSinceHumanTouch(id) }
            : {}),
          holderAway: () => this.holderAway(this.item(id)),
        },
      );
    } catch (err) {
      if (usage) this.sessions.restoreProtocolUsage(session.id, usage);
      throw err;
    }
    // an issues verdict that freed the claim (dead or outgrown holder,
    // attempts exhausted) cleans the work up but keeps the branch
    if (claim && r.meta.status !== REVIEW_STATUS && r.meta.status !== PROGRESS_STATUS) {
      await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
    }
    return { ...r, warnings };
  }

  /**
   * Compat alias, one release only: a bounce is a `review` with an
   * `issues` verdict — it routes through review so it gets the same
   * required-field gates (summary, ask_human card), claim rules and cap.
   */
  async bounce(
    id: string,
    session: Session,
    reason: string,
    summary?: string,
    findings?: ReviewFinding[],
    askHuman?: AskHuman,
    answers?: { source: string; answer: string }[],
  ) {
    return this.review(id, session, "issues", reason, summary, undefined, undefined, findings, askHuman, answers);
  }

  /**
   * The human's send-back button on a review card (TE-0176): the same
   * issues verdict the agent review flow uses — live holder keeps the
   * claim and fixes, a dead or outgrown holder's claim goes to `ready`
   * (branch kept), a holder on another machine is left untouched. The
   * human is never capped and never flagged needs_human.
   */
  async sendBack(id: string, note?: string) {
    const it = this.item(id);
    const claim = it.claim;
    const r = await this.humanPerform(
      id,
      { type: REVIEW_ACTION, verdict: "issues", note },
      { holderAway: () => this.holderAway(this.item(id)) },
    );
    if (claim && r.meta.status !== REVIEW_STATUS && r.meta.status !== PROGRESS_STATUS) {
      await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
    }
    return r;
  }

  /**
   * The holder pulls its own submission back to keep working:
   * in_review → in_progress, claim and worktree kept.
   */
  async withdraw(id: string, actor: Session | "human") {
    const it = this.item(id);
    const rec = actor === "human" ? await this.adviceFor(it.meta.id) : undefined;
    const r = await this.store.perform(id, it.meta.version, this.actorFor(actor), {
      type: "withdraw",
    });
    if (rec) await this.recordAdviceOutcome(it, rec, "withdraw");
    return r;
  }

  /**
   * The holder is stuck: record problem / tried / state / next in the task's
   * ## Handoff, release the claim (branches kept) so a fresh session — or a
   * stronger tier after escalate_after attempts — picks it up from the note.
   */
  async handoff(
    id: string,
    session: Session,
    h: { problem: string; tried: string; state?: string; next?: string },
  ) {
    const it = this.item(id);
    const claim = it.claim;
    // TE-0358: the session's protocol meter flushes onto the handoff event
    const usage = this.sessions.takeProtocolUsage(session.id);
    let r;
    try {
      r = await this.store.perform(id, it.meta.version, this.actorFor(session), {
        type: "handoff",
        ...h,
        ...(usage ? { protocol: usage } : {}),
      });
    } catch (err) {
      if (usage) this.sessions.restoreProtocolUsage(session.id, usage);
      throw err;
    }
    if (claim) await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
    return r;
  }

  /**
   * TE-0358: bye is the fourth flush point — the session ends, so its meter
   * cannot wait for a later transition. Writes one `protocol` action event:
   * on the session's item when it held exactly one claim, otherwise
   * itemless (the meter cannot say which held item the calls went to, and
   * copying the snapshot onto several items would double-count the
   * roll-ups — the held ids go into the note). Itemless still counts into
   * the role/kind rows. Best-effort: a flush failure never breaks the bye.
   */
  async protocolBye(session: Session): Promise<void> {
    const usage: SessionProtocolUsage | undefined = this.sessions.takeProtocolUsage(session.id);
    if (!usage) return;
    const held = [...this.index.claims.entries()]
      .filter(([, c]) => c.holder === session.id)
      .map(([item]) => item);
    const chars = usage.chars_in + usage.chars_out;
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: session.id,
      session: session.id,
      ...(held.length === 1 ? { item: held[0] } : {}),
      action: "protocol",
      note: `bye — ${usage.calls} calls, ${chars} chars${held.length > 1 ? ` (held: ${held.join(", ")})` : ""}`,
      data: { protocol: usage },
    });
  }

  /** A stronger session checks a light-authored draft; under solo an `ok` approves it. */
  async vet(id: string, session: Session, verdict: "ok" | "issues", note?: string) {
    const it = this.item(id);
    const r = await this.store.perform(id, it.meta.version, this.actorFor(session), {
      type: "vet",
      verdict,
      note,
    });
    // a feature is a delivery record — the human approves it (DESIGN §15);
    // TE-0798: the effective autonomy gates the daemon approve an `ok` vet
    if (verdict === "ok" && it.meta.type !== FEATURE_TYPE) {
      // TE-0798: check the policy before syncAppDomains writes — a blocked
      // item must not gain its Apps' domains just to be refused
      let policy = this.dispatchItemPolicy(it);
      if (this.policyRank(policy.autonomy.value) < this.policyRank("auto_approve")) {
        await this.policyRefusal(it, "approve_plan", policy, {
          need: "auto_approve",
          state: `v${it.meta.version}`,
        });
        return { ...r, approved: false };
      }
      // TE-0767: union the resolved Apps' domains before the status
      // moves; re-read the version setDomains may have bumped.
      await this.syncAppDomains(id);
      const cur = this.item(id);
      policy = this.dispatchItemPolicy(cur);
      // TE-0764: a draft with no App stays a draft — the human's approve
      // is the gate that refuses it, auto-approve does not bypass it
      if (this.appLinkCheck(cur).holds) {
        if (this.policyRank(policy.autonomy.value) >= this.policyRank("auto_approve")) {
          await this.store.perform(
            id,
            cur.meta.version,
            this.daemonActor(),
            { type: "approve_plan" },
            this.appLinkCtx(id),
          );
          await this.store.annotate(id, {
            heading: "Log",
            lines: [
              `- auto-approved after vet ok (autonomy: ${policy.autonomy.value} — ${this.policySourceText(policy)})`,
            ],
          });
          return { ...r, approved: true };
        }
        await this.policyRefusal(cur, "approve_plan", policy, {
          need: "auto_approve",
          state: `v${cur.meta.version}`,
        });
      }
      return { ...r, approved: false };
    }
    return { ...r, approved: false };
  }

  /** Human: set or clear the tier an item needs; `reset` zeroes its attempts. */
  async setTier(id: string, tier?: Session["tier"], reset = false) {
    return this.humanPerform(id, {
      type: "set_tier",
      tier,
      reset,
    });
  }

  /**
   * Bounces by AI reviewers this item took since anything else happened to
   * it — the holder's fix/submit cycle in between doesn't count, but any
   * human/daemon action or a new claim starts a fresh cycle (loop guard).
   * Best-effort: reads the merged event streams, so a machine behind on
   * pull may miss the most recent bounces from other machines.
   */
  private async aiBouncesSinceHumanTouch(id: string): Promise<number> {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    let bounces = 0;
    for (const e of [...r.events].reverse()) {
      if (e.item !== id) continue;
      // a review event by the human (the send-back button) is a human
      // touch — the AI send-back count starts over
      if (e.action === REVIEW_ACTION && e.actor === "human") break;
      // legacy bounce events and unified issues-reviews both count
      if (e.action === "bounce" || (e.action === REVIEW_ACTION && (e.note ?? "").startsWith("issues"))) {
        bounces++;
        continue;
      }
      // the holder's own line of work between bounces — a withdraw +
      // resubmit is still the same agent's attempt, not a human touch
      if (
        e.action === "submit" ||
        e.action === "log" ||
        e.action === REVIEW_ACTION ||
        e.action === "ask" ||
        e.action === "withdraw"
      ) {
        continue;
      }
      break;
    }
    return bounces;
  }

  /**
   * Metrics derived from the merged event log — nothing is stored (GL-0317).
   * No `plan` → per-agent scorecard plus tier and domain roll-ups over the
   * whole workspace. `plan` → roll-up of that plan and its parts.
   * TE-0291: `since` windows every event-derived section — an ISO timestamp
   * or a duration like "7d" (the team page's health tiles read `since=7d`).
   * `lessons` is a file scan, not an event derivation — it stays unwindowed.
   */
  async metrics(plan?: string, since?: string) {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const { deriveMetrics, rollUp, agentKind, deriveReviewers, deriveLessonNudges, deriveProtocol, deriveAdviceTrust } = await import("../../core/metrics/metrics.js");
    const { deriveLessonUse } = await import("../../core/metrics/lesson_use.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    let sinceMs: number | undefined;
    if (since !== undefined) {
      const iso = Date.parse(since);
      if (!Number.isNaN(iso)) {
        sinceMs = iso;
      } else {
        // parseDuration throws on a bad value — that and an unparsable
        // string are the same answer to the caller
        try {
          sinceMs = this.clock.now() - parseDuration(since);
        } catch {
          throw new ValidationError(`bad since '${since}' — an ISO timestamp or a duration like '7d'`);
        }
      }
    }
    const events = sinceMs === undefined ? r.events : r.events.filter((e) => Date.parse(e.ts) >= sinceMs!);
    const window = sinceMs === undefined ? {} : { since: new Date(sinceMs).toISOString() };
    const stats = deriveMetrics(events, this.wsr.ws.config.agent_models);
    const lessons_after_hard = deriveLessonNudges(events);
    // TE-0404: the candidate lifecycle — every recorded lesson, how many
    // the human accepted, how many dropped
    const lessons = await lessonCandidateCounts(this.wsr.ws.plansDir);
    // TE-0429: per-lesson use — the machine-local shown counters joined
    // with the items' bounce stats; a file scan like `lessons`, it stays
    // unwindowed too
    const lesson_use = deriveLessonUse(
      (await this.liveLessons()).map((l) => l.ref),
      this.lessonShownStore().list(),
      stats,
    );
    // TE-0358: the protocol's own bill — calls, chars and ≈tokens per item,
    // rolled up by session role and agent kind
    const protocol = deriveProtocol(events, this.wsr.ws.config.agent_kinds);
    const protocolJson = () => ({
      totals: protocol.totals,
      roles: protocol.roles,
      kinds: protocol.kinds,
      items: Object.fromEntries(protocol.items),
    });
    // TE-0436: the digest size ledger — item-owned before/after chars for
    // the done items in scope. The estimate needs the overlay source text,
    // so it is gathered here rather than inside the pure metrics module.
    const { deriveDoneBriefChars } = await import("../../core/metrics/brief.js");
    const planIds = plan ? new Set([plan, ...this.index.descendants(plan)]) : undefined;
    const doneItems = [...this.index.items.values()].filter(
      (item) =>
        item.meta.status === DONE_STATUS &&
        (!planIds || planIds.has(item.meta.id)) &&
        // TE-0817: a standing type's terminal state is not finished work
        !standingNode(this.index.packOf(item) ?? PACK, item),
    );
    const doneRows: { item: IndexedItem; sourceText?: string; pack?: Pack }[] = await Promise.all(
      doneItems.map(async (item) => {
        let sourceText: string | undefined;
        try {
          const source = await this.source(item);
          if (source && !("missing" in source)) sourceText = source.text;
        } catch {
          sourceText = undefined;
        }
        return { item, sourceText, pack: this.index.packOf(item) };
      }),
    );
    const done_brief_chars = deriveDoneBriefChars(doneRows);

    if (plan) {
      const ids = new Set([plan, ...this.index.descendants(plan)]);
      const parts = [...ids]
        .filter((id) => this.index.items.has(id))
        .sort()
        .map((id) => {
          const it = this.index.items.get(id)!;
          return {
            id,
            title: it.meta.title,
            status: it.meta.status,
            tier: it.meta.tier ?? "unset",
            domains: it.meta.domains,
            metrics: stats.get(id) ?? null,
            protocol: protocol.items.get(id) ?? null,
          };
        });
      return {
        plan,
        totals: rollUp(
          parts.map((p) => p.metrics).filter((m): m is NonNullable<typeof m> => m !== null),
        ),
        parts,
        lessons_after_hard,
        lessons,
        done_brief_chars,
        warnings: r.warnings,
        ...window,
      };
    }

    const by = (keyOf: (id: string) => string | string[] | undefined) => {
      const buckets = new Map<string, ItemMetrics[]>();
      for (const m of stats.values()) {
        const keys = keyOf(m.id) ?? "untagged";
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          const list = buckets.get(k) ?? [];
          list.push(m);
          buckets.set(k, list);
        }
      }
      return [...buckets.entries()]
        .map(([key, list]) => ({ key, ...rollUp(list) }))
        .sort((a, b) => b.done - a.done || a.key.localeCompare(b.key));
    };

    return {
      totals: rollUp([...stats.values()]),
      // GL-0364: scorecard rows are agent KINDS — devin-sl0005 rolls into
      // devin — each row names its member session names with their counts
      agents: (() => {
        const kinds = new Map<string, ItemMetrics[]>();
        for (const m of stats.values()) {
          if (!m.worker) continue;
          const kind = agentKind(m.worker, this.wsr.ws.config.agent_kinds);
          const list = kinds.get(kind) ?? [];
          list.push(m);
          kinds.set(kind, list);
        }
        return [...kinds.entries()]
          .map(([key, list]) => {
            const byName = new Map<string, { items: number; done: number }>();
            for (const m of list) {
              const e = byName.get(m.worker!) ?? { items: 0, done: 0 };
              e.items++;
              e.done += m.done;
              byName.set(m.worker!, e);
            }
            return {
              key,
              ...rollUp(list),
              members: [...byName.entries()]
                .map(([name, c]) => ({ name, ...c }))
                .sort((a, b) => b.items - a.items || a.name.localeCompare(b.name)),
            };
          })
          .sort((a, b) => b.done - a.done || a.key.localeCompare(b.key));
      })(),
      tiers: by((id) => this.index.items.get(id)?.meta.tier ?? "unset"),
      // GL-0365: one row per submit model ("unknown" for submits without
      // one). An item with no submits credits no model — it is skipped,
      // not counted as unknown.
      models: (() => {
        const buckets = new Map<string, ItemMetrics[]>();
        for (const m of stats.values()) {
          for (const model of m.models) {
            const list = buckets.get(model) ?? [];
            list.push(m);
            buckets.set(model, list);
          }
        }
        return [...buckets.entries()]
          .map(([key, list]) => ({ key, ...rollUp(list) }))
          .sort((a, b) => b.done - a.done || a.key.localeCompare(b.key));
      })(),
      reviewers: deriveReviewers(events, this.wsr.ws.config.agent_models),
      // TE-0368: the human's follow record per advice type — the same rows
      // GET /api/advice/trust serves
      advice: deriveAdviceTrust(events),
      domains: by((id) => {
        const d = this.index.items.get(id)?.meta.domains;
        return d && d.length ? d : "untagged";
      }),
      protocol: protocolJson(),
      lessons_after_hard,
      lessons,
      lesson_use,
      done_brief_chars,
      warnings: r.warnings,
      ...window,
    };
  }

  /**
   * Drill-down behind one metrics number — the items inside a bucket.
   * `by` is the scorecard section (agents / tiers / models / domains /
   * reviewers / all), `key` the row inside it; `member` narrows an agent
   * kind to one session name. `field` is the clicked column: scorecards
   * filter on it (done, bounces, handoffs, rounds, claims, rejects, cost,
   * durations; "items" keeps the whole bucket), reviewers pick the
   * verdict list (ok / issues / wrong_ok).
   */
  async metricsDrill(q: { by?: string; key?: string; field?: string; member?: string }) {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const { deriveMetrics, agentKind, deriveReviewers, deriveProtocol, median } = await import("../../core/metrics/metrics.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    const stats = deriveMetrics(r.events, this.wsr.ws.config.agent_models);
    const by = q.by ?? "all";

    if (by === "protocol") {
      // TE-0358: `key` = an item id → that item's per-tool counts;
      // `field` = roles|kinds → the items inside that roll-up row
      const protocol = deriveProtocol(r.events, this.wsr.ws.config.agent_kinds);
      if (q.field === "roles" || q.field === "kinds") {
        const row = (q.field === "roles" ? protocol.roles : protocol.kinds).find(
          (x) => x.key === q.key,
        );
        const items = (row?.items ?? []).map((p) => {
          const it = this.index.items.get(p.id);
          return {
            id: p.id,
            title: it?.meta.title ?? "",
            status: it?.meta.status ?? "",
            calls: p.calls,
          };
        });
        return { by, key: q.key, field: q.field, member: q.member, items };
      }
      const p = q.key ? protocol.items.get(q.key) : undefined;
      const it = q.key ? this.index.items.get(q.key) : undefined;
      return {
        by,
        key: q.key,
        field: q.field,
        member: q.member,
        item: p
          ? {
              id: p.id,
              title: it?.meta.title ?? "",
              status: it?.meta.status ?? "",
              calls: p.calls,
              chars: p.chars,
              tokens: p.tokens,
              sessions: p.sessions,
              tools: Object.entries(p.tools)
                .map(([tool, u]) => ({
                  tool,
                  calls: u.calls,
                  chars_in: u.chars_in,
                  chars_out: u.chars_out,
                }))
                .sort(
                  (a, b) =>
                    b.chars_in + b.chars_out - (a.chars_in + a.chars_out) ||
                    a.tool.localeCompare(b.tool),
                ),
            }
          : null,
      };
    }

    let list: ItemMetrics[];
    if (by === "reviewers") {
      // a reviewer number counts verdicts, not item stats — the drill lists
      // the verdict events (one row per review round, items may repeat)
      const row = deriveReviewers(r.events, this.wsr.ws.config.agent_models).find((x) => x.model === q.key);
      const refs =
        q.field === "ok" ? row?.ok_events : q.field === "wrong_ok" ? row?.wrong_ok_events : (row?.issues_events ?? []);
      const items = (refs ?? [])
        .map((ref) => {
          const it = this.index.items.get(ref.item);
          return { id: ref.item, title: it?.meta.title ?? "", status: it?.meta.status ?? "", verdict: q.field, actor: ref.actor, ts: ref.ts };
        })
        .sort((a, b) => b.ts.localeCompare(a.ts));
      return { by, key: q.key, field: q.field, member: q.member, items };
    } else {
      list = [...stats.values()].filter((m) => {
        switch (by) {
          case "all":
            return true;
          case "agents": {
            if (!m.worker) return false;
            if (q.member && m.worker !== q.member) return false;
            return agentKind(m.worker, this.wsr.ws.config.agent_kinds) === q.key;
          }
          case "tiers":
            return (this.index.items.get(m.id)?.meta.tier ?? "unset") === q.key;
          case "models":
            return m.models.has(q.key ?? "");
          case "domains": {
            const d = this.index.items.get(m.id)?.meta.domains;
            return (d && d.length ? d : ["untagged"]).includes(q.key ?? "");
          }
          default:
            return false;
        }
      });
    }

    const keep = (m: ItemMetrics): boolean => {
      switch (q.field) {
        case DONE_STATUS:
          return m.done > 0;
        case "bounces":
          return m.bounces > 0;
        case "handoffs":
          return m.handoffs > 0;
        case "rounds":
          return m.review_rounds > 0;
        case "claims":
          return m.claims > 0;
        case "rejects":
          return m.rejects > 0;
        case "cost":
          return m.tokens_in + m.tokens_out > 0 || m.usd > 0;
        case "durations":
          return m.claim_to_accept_ms.length > 0;
        default:
          return true; // "items", reviewer fields, unknown fields
      }
    };

    const items = list
      .filter(keep)
      .map((m) => {
        const it = this.index.items.get(m.id);
        return {
          id: m.id,
          title: it?.meta.title ?? "",
          status: it?.meta.status ?? "",
          worker: m.worker,
          models: [...m.models].sort(),
          claims: m.claims,
          review_rounds: m.review_rounds,
          bounces: m.bounces,
          handoffs: m.handoffs,
          rejects: m.rejects,
          done: m.done,
          median_claim_to_accept_ms: median(m.claim_to_accept_ms),
          tokens_in: m.tokens_in,
          tokens_out: m.tokens_out,
          usd: m.usd,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    return { by, key: q.key, field: q.field, member: q.member, items };
  }

  /**
   * TE-0595: the metrics page's counts panel — per-item event timestamps
   * (processed / done / submitted) replayed from the log. The page turns
   * them into the local-day windows and applies the inbox search grammar
   * itself, so the endpoint ships raw stamps, not pre-bucketed counts.
   */
  async metricsCounts() {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const { deriveCounts } = await import("../../core/metrics/counts.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    const counts = deriveCounts(r.events);
    return {
      items: Object.fromEntries([...counts.entries()].map(([id, c]) => [id, c])),
      warnings: r.warnings,
    };
  }

  /**
   * Daily digest (GL-0320): finished / stuck / waits-for-you since the last
   * human action — or since an ISO ts the caller passes. Read-only.
   */
  async digest(since?: string) {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const { buildDigest } = await import("../../core/metrics/digest.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    const d = buildDigest(r.events, this.index.items, {
      since,
      staleAfterMs: parseDuration(this.wsr.ws.config.stale_after),
      maxAttempts: this.wsr.ws.config.max_attempts,
      now: this.clock.now(),
      // TE-0817: a standing type's nodes are never finished work — the
      // digest's finished/stuck/waits lists skip them
      packOf: (it) => this.index.packOf(it),
    });
    return { ...d, warnings: r.warnings };
  }

  /** `te rollback` — restore claim snapshots back onto live targets (RS-0006/7). */
  async rollback(id: string, force = false) {
    const it = this.item(id);
    // a stale snapshot must not silently revert live state long after the fact
    if (it.meta.status === DONE_STATUS && !force) {
      throw new TeError(
        "INVALID_TRANSITION",
        `${id} is done — rollback refused (use --force to override)`,
      );
    }
    const claimRes = new Set((it.claim?.targets ?? []).map((t) => parseTargetRef(t).resource));
    const snaps = await itemSnapshots(this.wsr.ws, id, this.home);
    const resources = [...new Set([...claimRes, ...snaps])];
    const restored = await rollbackWork(this.wsr.ws, id, resources, this.home);
    if (!restored.length) {
      throw new NotFoundError(`no snapshots for ${id}`);
    }
    await this.store.annotate(id, {
      heading: "Log",
      lines: [`- rollback: restored snapshot for ${restored.map((r) => `@${r}`).join(", ")}`],
    });
    return { restored };
  }

  async propose(
    drafts: Array<{
      type?: string;
      title: string;
      project?: string;
      targets?: string[];
      depends_on?: string[];
      parent?: string;
      feature?: string;
      relates?: string[];
      found_by?: string[];
      summary?: string;
      acceptance?: string[];
      touches?: string[];
      /** TE-0768: the Apps an idea or discussion is about — App names or
       *  keys, resolved like Touches prefixes; also writable through
       *  `fields: {apps: [...]}` */
      apps?: string[];
      checks?: Check[];
      /** body text of the node's ## sections, keyed by heading — the
       *  discuss kind's fixed set and the type's pack-declared ones (TE-0422) */
      sections?: Record<string, string>;
      simple?: string;
      domains?: string[];
      tier?: "light" | "standard" | "heavy";
      /** TE-0648: the kernel priority — a number for the Forge packs, a
       *  pack's enum word where the pack re-declared it (Focus) */
      priority?: number | string;
      /** TE-0460: pack-owned node fields — validated against the pack's
       *  node_fields map in the store */
      fields?: Record<string, unknown>;
      /** TE-0527: folder id the new node is filed in, in the create write itself */
      folder?: string;
    }>,
    actor: Session | "human" | "daemon",
  ) {
    // Every non-idea item lands with at least one domain: explicit, else
    // inferred from title/touches/summary via the workspace vocabulary; a
    // fix (type `bug`, or fix words in title/summary) always carries `bug`.
    // An item that still has none is refused — an untagged task is
    // invisible to domain filters and suggestions.
    const defs = await this.store.currentDomains();
    const appWarnings: string[] = [];
    // TE-0794: work outside the session focus warns — a locked focus
    // refuses. `actor` is a Session only for agent calls; human/daemon
    // writes carry no focus.
    const focusSession = typeof actor === "object" ? actor : undefined;
    const focusApps = this.focusAppIdSet(focusSession);
    const focusWarns: string[] = [];
    const focusRefuse = (line: string) => new ForbiddenError(line);
    if (
      focusSession?.focus &&
      this.wsr.ws.name.toLowerCase() !== focusSession.focus.workspace.toLowerCase()
    ) {
      const w = this.focusOutside(
        focusSession,
        [`propose lands in workspace '${this.wsr.ws.name}'`],
        focusRefuse,
      );
      if (w) focusWarns.push(w);
    }
    const enriched = drafts.map((d, i) => {
      let domains = normalizeDomains(d.domains ?? []);
      // TE-0180: a discussion infers too — a saved chat with no #tag is
      // invisible to domain filters and search. The refusal below still
      // covers tasks only: an unmatched chat stays untagged, never refused.
      if (!domains.length && d.type !== IDEA_TYPE) {
        domains = rankDomains(
          {
            strong: [d.title, ...(d.touches ?? [])].join("\n"),
            lead: [d.summary, ...Object.values(d.sections ?? {})]
              .filter(Boolean)
              .join("\n"),
            body: "",
          },
          defs,
        );
      }
      const isFix = isProblemType(d.type) || FIX_WORDS.test(`${d.title}\n${d.summary ?? ""}`);
      if (isFix && !domains.some(isProblemType)) domains = [...domains, PROBLEM_TYPE];
      // TE-0767: the item inherits its Apps' domains — a union with what
      // was given or inferred, never a removal. Runs before the
      // non-empty rule so an App's domains satisfy it; dormant without
      // the apps pack (touchesAppIds answers []).
      const appDomains = this.appDomainNames(
        this.touchesAppIds(this.packForType(d.type ?? DEFAULT_TYPE), d.touches),
      );
      if (appDomains.length) domains = normalizeDomains([...domains, ...appDomains]);
      if (!domains.length && !isSourceType(d.type)) {
        throw new ValidationError(
          `propose item ${i} '${d.title}': no domain given and none inferred — a task needs at least one domain`,
        ).withNext('propose — pass domains: ["<domain>"]');
      }
      // TE-0766: Touches prefixes resolve against the Apps at write time —
      // an unknown or ambiguous prefix refuses naming the nearest App, a
      // case-only miss stores the App key's own case, and empty/TBD
      // Touches without a cross-cutting mark only warns (approval is the
      // gate that refuses it). Dormant without the apps pack.
      const appCheck = this.touchesAppCheck(
        this.packForType(d.type ?? DEFAULT_TYPE),
        d.type ?? DEFAULT_TYPE,
        d.touches,
        { title: d.title, summary: d.summary, domains },
        `propose item ${i} '${d.title}'`,
      );
      if (appCheck.warning) appWarnings[i] = appCheck.warning;
      // TE-0794: a Touches App outside the focus Apps warns — locked refuses
      if (focusApps) {
        const draftApps = this.touchesAppIds(
          this.packForType(d.type ?? DEFAULT_TYPE),
          appCheck.touches ?? d.touches,
        );
        const outside = draftApps.filter((a) => !focusApps.has(a.toLowerCase()));
        if (outside.length) {
          const w = this.focusOutside(
            focusSession,
            [`item '${d.title}' touches Apps ${outside.join(", ")}`],
            focusRefuse,
          );
          if (w) focusWarns.push(w);
        }
      }
      // TE-0768: `apps` names the Apps an idea or discussion is about —
      // the same K-b write rules as Touches on the bare names the field
      // stores; it lands through `fields:` like every pack-owned name
      const appsCheck = this.appsFieldCheck(
        this.packForType(d.type ?? DEFAULT_TYPE),
        d.apps ?? d.fields?.apps,
        { title: d.title, summary: d.summary, domains },
        `propose item ${i} '${d.title}'`,
      );
      const fields =
        appsCheck.apps === undefined
          ? d.fields
          : { ...(d.fields ?? {}), apps: appsCheck.apps };
      // a follow-up stays in the project of the work it was found in — a
      // fix of a teamengage item is teamengage work, not default-project
      // work. Only one unambiguous project inherits; mixed or unknown
      // projects keep the workspace default.
      let project = d.project;
      if (!project) {
        // a root-project origin counts too ("" below): global+root is
        // ambiguous and keeps the default, like two different projects
        const srcProjects = new Set<string>();
        for (const ref of d.found_by ?? []) {
          if (/^#\d+$/.test(ref.trim())) continue;
          // a malformed ref throws in assertFoundBy below with the proper
          // message — inheritance just ignores it here
          let parsed;
          try {
            parsed = parseItemRef(ref);
          } catch {
            continue;
          }
          if (parsed.workspace) continue;
          const src = this.index.get(parsed.id);
          if (src) srcProjects.add(src.meta.project ?? "");
        }
        const only = srcProjects.size === 1 ? [...srcProjects][0] : "";
        if (only) project = only;
      }
      // TE-0793: still no project → the workspace this call resolved to
      // supplies the default. A session focus routes the call to its
      // workspace (pickWorkspace), so the item lands in the focus
      // workspace's default project unless the caller named another.
      // TE-0342: the same four ## Checks rules findings() reports — a bad
      // check is refused before the item exists, not after. Overlay mode
      // only: the task file's **Touches:** line is what the check repos are
      // judged against, and standard-mode item files carry no Touches
      // (createItems drops the field), so there is nothing faithful to
      // check against there. Only the types whose file renders ## Checks
      // are checked; a feature's work-order fields (checks included) are
      // refused by the store with its own error.
      if (
        this.wsr.ws.config.mode === "overlay" &&
        !(isSourceType(d.type ?? DEFAULT_TYPE) || (d.type ?? DEFAULT_TYPE) === FEATURE_TYPE)
      ) {
        const touches = parseTouches(`touches: ${(appCheck.touches ?? d.touches ?? []).join("; ")}`);
        for (const fault of checkFaults(d.checks ?? [], touches)) {
          throw new ValidationError(`propose item ${i} '${d.title}': ${fault}`);
        }
      }
      // TE-0534: a sections key names a declared heading only — the
      // document writers emit the type's declared sections and, for a
      // discuss kind, the fixed DISCUSSION_SECTIONS, and drop every other
      // key without a word (a captured chat once landed as an empty
      // skeleton). A case-insensitive match normalizes to the canonical
      // spelling; an unknown key is refused with the valid set — the
      // caller fixes the key instead of losing the body.
      let sections = d.sections;
      if (sections !== undefined) {
        const ty = d.type ?? DEFAULT_TYPE;
        const valid = new Map<string, string>();
        for (const h of typeSpec(PACK, ty)?.sections ?? []) valid.set(h.toLowerCase(), h);
        if (kindOf(ty) === "discuss" || ty === DISCUSSION_TYPE) {
          for (const h of DISCUSSION_SECTIONS) valid.set(h.toLowerCase(), h);
        }
        const kernel = new Map<string, string>(
          KERNEL_NODE_SECTIONS.map((h) => [h.toLowerCase(), h]),
        );
        const normalized: Record<string, string> = {};
        const managed: string[] = [];
        const unknown: string[] = [];
        for (const [k, v] of Object.entries(sections)) {
          const bare = k.replace(/^#+\s*/, "").trim();
          const canonical = valid.get(bare.toLowerCase());
          if (canonical !== undefined) normalized[canonical] = v;
          else if (kernel.has(bare.toLowerCase())) managed.push(k);
          else unknown.push(k);
        }
        if (managed.length || unknown.length) {
          const parts: string[] = [];
          if (managed.length) {
            parts.push(
              `${managed.map((k) => `'${k}'`).join(", ")} ${managed.length === 1 ? "is" : "are"} kernel-managed — set summary/acceptance/checks/simple fields, not sections`,
            );
          }
          if (unknown.length) {
            parts.push(
              `unknown sections ${unknown.map((k) => `'${k}'`).join(", ")} — a ${ty} node takes ${valid.size ? [...valid.values()].map((h) => `"${h}"`).join(", ") : "no sections"}`,
            );
          }
          throw new ValidationError(`propose item ${i} '${d.title}': ${parts.join("; ")}`);
        }
        sections = normalized;
      }
      // `apps` never rides the draft — it lands through `fields:`
      const { apps: _apps, ...rest } = d;
      return { ...rest, project, domains, sections, touches: appCheck.touches, fields };
    });
    void this.actorFor(actor);
    // DE-0299/TE-0653: id and file-number allocation reads the plans
    // upstream too — and every other remote te sync uses, so two machines
    // cannot mint the same id or TASK/PHASE number while sync is manual.
    // Auto mode pulls first so local and remote agree; manual mode fetches
    // so the tracking refs at least show what the other machines took. A
    // remote that does not answer never blocks the propose — the reply
    // warns that the new ids may clash. The pull lands before validation
    // too — refs the remote already holds resolve.
    let autoSynced = false;
    let warn: string | undefined;
    if (this.wsr.ws.config.sync === "auto") {
      autoSynced = await pullBeforeMutation(this.wsr);
    }
    const remotesFetch = await fetchPlanRemotes(this.wsr.ws.plansDir);
    if (remotesFetch.unreachable.length) {
      warn = `remote unreachable (${remotesFetch.unreachable.join(", ")}) — the new IDs may clash`;
    }
    // found_by refs: `#N` points into this batch (checked by the store); others must exist
    for (const d of drafts) {
      this.assertFoundBy(
        "",
        (d.found_by ?? []).filter((r) => !/^#\d+$/.test(r.trim())),
      );
    }
    // TE-0341: refuse a same-title duplicate — two sessions, or one session
    // after a retry, must not land the same item twice. An open item of the
    // same project counts (terminal statuses do not — the pack decides what
    // is finished). A draft that names the match in relates, depends_on or
    // found_by knows it exists — create it anyway.
    const openTitles = new Map<string, string>();
    for (const it of this.index.items.values()) {
      if (PACK.terminal.has(it.meta.status)) continue;
      openTitles.set(`${it.meta.project ?? ""}\n${titleKey(it.meta.title ?? "")}`, it.meta.id);
    }
    const batchTitles = new Map<string, number>();
    for (const [i, d] of enriched.entries()) {
      const named = new Set<string>();
      for (const ref of [...(d.relates ?? []), ...(d.depends_on ?? []), ...(d.found_by ?? [])]) {
        named.add(ref.trim());
        try {
          const p = parseItemRef(ref);
          if (!p.workspace) named.add(p.id.toUpperCase());
        } catch {
          // a malformed ref fails validation elsewhere — it just never names a match
        }
      }
      const key = `${d.project ?? ""}\n${titleKey(d.title)}`;
      const existing = openTitles.get(key);
      if (existing && !named.has(existing)) {
        throw new ValidationError(
          `propose item ${i} '${d.title}': an open item already has this title — ${existing}. ` +
            `Use ${existing}, or name it in relates, depends_on or found_by to create anyway.`,
        );
      }
      const dup = batchTitles.get(key);
      if (dup !== undefined && !named.has(`#${dup}`)) {
        throw new ValidationError(
          `propose item ${i} '${d.title}': same title as item ${dup} in this call — ` +
            `name it in relates, depends_on or found_by to create anyway.`,
        );
      }
      batchTitles.set(key, i);
    }
    // TE-0538 / SV2: a relation's shape map refuses a wrong-typed edge at
    // propose — `#N` refs resolve to the batch item's declared type
    const baseResolve = this.shapeRefResolver();
    const batchResolve = (ref: string) => {
      const m = /^#(\d+)$/.exec(ref.trim());
      if (m) {
        const d = enriched[Number(m[1])];
        return d ? { type: d.type ?? DEFAULT_TYPE } : undefined;
      }
      return baseResolve(ref);
    };
    for (const [i, d] of enriched.entries()) {
      const ty = d.type ?? DEFAULT_TYPE;
      const writes: Record<string, unknown> = {};
      if (d.parent) writes.parent = d.parent;
      if (d.depends_on?.length) writes.depends_on = d.depends_on;
      if (d.relates?.length) writes.relates = d.relates;
      if (d.found_by?.length) writes.found_by = d.found_by;
      if (d.feature) writes.feature = d.feature;
      for (const [k, v] of Object.entries(d.fields ?? {})) writes[k] = v;
      this.assertRelationShape(
        this.packForType(ty),
        ty,
        writes,
        batchResolve,
        `propose item ${i} '${d.title}'`,
      );
    }
    const r = await this.store.createItems(
      // `type` after the spread: a caller may send the key with undefined
      // (the REST route does), which would otherwise erase the default
      enriched.map((d) => ({ ...d, type: d.type ?? DEFAULT_TYPE })),
      this.actorFor(actor),
    );
    // TE-0798: the effective autonomy decides — auto_approve/auto_accept
    // lands an agent's follow-up/fix of known work ready; approve_each and
    // human_only leave it a draft and the refusal names the policy source.
    // Epics, free-standing items and features stay drafts, and a human's
    // own proposal is never auto-approved.
    let ready: string[] = [];
    if (actor !== "human") {
      const knownRef = (ref: string) => {
        try {
          const dep = this.index.items.get(parseItemRef(ref).id);
          return dep !== undefined && dep.meta.status !== DROPPED_STATUS;
        } catch {
          return false;
        }
      };
      for (const id of r.ids) {
        const it = this.index.items.get(id);
        if (
          !it ||
          isContainerType(it.meta.type) ||
          isSourceType(it.meta.type) ||
          it.meta.type === FEATURE_TYPE
        )
          continue;
        if (it.meta.authored_tier === "light") continue; // a stronger session vets it first
        // TE-0199: a bug named in found_by of known work is a follow-up too —
        // found_by stays reference-only (no ordering, no dep gate)
        const isBug = isProblemItem(it.meta);
        const foundBy = it.meta.found_by ?? [];
        const followUp =
          (it.meta.depends_on.length > 0 && it.meta.depends_on.every(knownRef)) ||
          (isBug && foundBy.length > 0 && foundBy.every(knownRef));
        if (!followUp) continue;
        // TE-0754: plan approval gates the whole subtree — a child whose
        // ancestor plan is still a draft (or held) stays draft even when
        // every dep is already known; approving the plan releases it later
        if (it.paused) continue;
        // TE-0764: a follow-up with no App stays a draft — the human's
        // approve is the gate that refuses it, auto-approve does not bypass
        if (!this.appLinkCheck(it).holds) continue;
        const policy = this.dispatchItemPolicy(it);
        if (this.policyRank(policy.autonomy.value) < this.policyRank("auto_approve")) {
          await this.policyRefusal(it, "approve_plan", policy, {
            need: "auto_approve",
            state: `v${it.meta.version}`,
          });
          continue;
        }
        await this.store.perform(
          id,
          it.meta.version,
          this.daemonActor(),
          { type: "approve_plan" },
          this.appLinkCtx(id),
        );
        await this.store.annotate(id, {
          heading: "Log",
          lines: [
            `- auto-approved: follow-up task (autonomy: ${policy.autonomy.value} — ${this.policySourceText(policy)})`,
          ],
        });
        ready.push(id);
      }
    }
    // DE-0299 sync:auto — publish the new items. A successful push is also
    // the proof that no other machine took the same ids: a refused push
    // means the remote moved — when it took our ids the items are
    // renumbered to fresh ids and the push retried once.
    let ids = r.ids;
    if (this.wsr.ws.config.sync === "auto" && autoSynced) {
      let push = await pushPlansAuto(this.wsr);
      if (!push.pushed && push.diverged) {
        const remoteTaken = await remotePlanIds(this.wsr.ws.plansDir);
        const collided = r.ids.filter((id) => remoteTaken.has(id));
        if (collided.length) {
          const { idPrefix } = await import("../../core/address/refs.js");
          const taken = new Set([...this.index.items.keys(), ...remoteTaken]);
          const renames = new Map<string, string>();
          for (const oldId of collided) {
            const fresh = allocateId(idPrefix(oldId), taken);
            taken.add(fresh);
            renames.set(oldId, fresh);
          }
          // fold the unpushed commits onto the remote tip with fresh ids —
          // a refusal means human work stands in the way: report, keep local
          try {
            await this.store.repairIdCollision(renames);
            void this.wsr.overlay?.rescan();
            const renamed = Object.fromEntries(renames);
            ids = r.ids.map((id) => renamed[id] ?? id);
            ready = ready.map((id) => renamed[id] ?? id);
            push = await pushPlansAuto(this.wsr);
          } catch (e) {
            warn = `items kept local — ${(e as Error).message}`;
          }
        }
      }
      if (!warn && !push.pushed && push.reason) warn = `items kept local — ${push.reason}`;
    }
    // TEO-0016: with the final ids in the index, the open batch takes its
    // growth closure — found_by first, then the members' depends_on edges.
    await this.batchGrowthSweep(actor);
    // GF3: a graphify blast-radius hint per item — files the touched code
    // reaches that its Touches do not name. A hint only; it never refuses.
    const impact = await this.graphifyProposeHints(enriched, ids);
    // TE-0766: one warning line per draft whose Touches names no App —
    // the draft lands anyway; approval is the gate that refuses it
    const warnings = [
      ...appWarnings
        .map((w, i) => (w ? `${ids[i]}: ${w}` : undefined))
        .filter((w): w is string => w !== undefined),
      ...focusWarns,
    ];
    return { ...r, ids, ready, impact, ...(warnings.length ? { warnings } : {}), ...(warn ? { warn } : {}) };
  }

  /**
   * TE-0704: mirror an item of another registered workspace into this one —
   * the human's answer to a refused `ws:ID` dependency. The store does the
   * idempotent write; this layer gathers the inputs: the source item's
   * title, domains, project name and prefix (its workspace's name/prefix
   * for a project-less item) and the machine-wide prefix use the W2/W3
   * suffix rule checks (TE-0516). Human only — it writes workspace.yaml.
   */
  async mirror(
    src: {
      /** the canonical `ws:ID` source ref (case already normalized) */
      ref: string;
      /** source workspace name */
      workspace: string;
      title: string;
      domains?: string[];
      /** source project name — the source workspace's name for a project-less item */
      projectName: string;
      /** source project prefix — the source workspace's prefix for a project-less item */
      projectPrefix: string;
    },
    actor: "human",
  ): Promise<{ id: string; project: string; created: boolean }> {
    const usedPrefixes = new Set(registeredPrefixUses(this.home).map((u) => u.prefix));
    const r = await this.store.mirror(
      {
        ref: src.ref,
        projectRef: `${src.workspace}:${src.projectName}`,
        project: src.projectName,
        prefix: src.projectPrefix,
        usedPrefixes,
        title: src.title,
        summary: `mirror of ${src.ref} — an item of workspace '${src.workspace}'`,
        domains: src.domains ?? [],
      },
      this.actorFor(actor),
    );
    return r;
  }

  private daemonActor(): Actor {
    return { kind: "daemon", session: "daemon", machine: this.wsr.store.machine };
  }

  // ---- delegation policy (TE-0798) ---------------------------------------

  private policyRank(level: AutonomyLevel): number {
    return AUTONOMY_LEVELS.indexOf(level);
  }

  /** May the daemon move this item at `need` autonomy or freer? */
  private policyAtLeast(it: IndexedItem, need: AutonomyLevel): boolean {
    return this.policyRank(this.dispatchItemPolicy(it).autonomy.value) >= this.policyRank(need);
  }

  private policySourceText(policy: EffectivePolicy): string {
    return policy.autonomy.sources.map((s) => `${s.kind} ${s.name}`).join(", ");
  }

  private policyRefusalMessage(policy: EffectivePolicy, move: string, need?: AutonomyLevel): string {
    const source = this.policySourceText(policy);
    return need === undefined
      ? `policy ${source} sets autonomy ${policy.autonomy.value} — the daemon cannot ${move}`
      : `policy ${source} sets autonomy ${policy.autonomy.value} — daemon ${move} needs ${need}`;
  }

  /**
   * One `policy_refusal` event per distinct refusal. A workspace-default
   * approve_each is the strict mode itself, not a per-item policy — it does
   * not log. App, group and domain sources do; human_only always does.
   */
  private async policyRefusal(
    it: IndexedItem,
    move: string,
    policy: EffectivePolicy,
    opts: { need?: AutonomyLevel; state?: string } = {},
  ): Promise<void> {
    if (
      policy.autonomy.value !== "human_only" &&
      !policy.autonomy.sources.some((s) => s.kind !== "workspace")
    )
      return;
    const source = this.policySourceText(policy);
    const key = [
      this.wsr.ws.plansDir,
      it.meta.id,
      move,
      opts.need ?? "",
      policy.autonomy.value,
      source,
      opts.state ?? "",
    ].join("\u0000");
    if (POLICY_REFUSALS_LOGGED.has(key)) return;
    POLICY_REFUSALS_LOGGED.add(key);
    const ev = await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "daemon",
      item: it.meta.id,
      action: "policy_refusal",
      note: `daemon ${move} refused — autonomy ${policy.autonomy.value}${opts.need ? ` (needs ${opts.need})` : ""}; source ${source}`,
      data: {
        item: it.meta.id,
        move,
        need: opts.need,
        autonomy: policy.autonomy.value,
        sources: policy.autonomy.sources,
        apps: it.resolved_apps ?? [],
      },
    });
    this.store.onEvent?.(ev);
  }

  /** `store.perform` for daemon moves — human_only refuses every one. */
  private async daemonPerform(
    id: string,
    version: number,
    action: Action,
    ctx: Parameters<WorkspaceRuntime["store"]["perform"]>[4] = {},
  ): Promise<PerformResult> {
    const it = this.item(id);
    const policy = this.dispatchItemPolicy(it);
    if (policy.autonomy.value === "human_only") {
      await this.policyRefusal(it, action.type, policy);
      throw new ForbiddenError(this.policyRefusalMessage(policy, action.type));
    }
    return this.store.perform(id, version, this.daemonActor(), action, ctx);
  }

  /**
   * TE-0456: the pack-declared automatic transitions due on this sweep.
   * The probe reads the same context a performed call reads — the item's
   * own pack, its live claim and dependency view, and this ops instance's
   * Clock for date-driven flags. The kernel answers at most one row per
   * item; this list carries no second row for a chain to run away.
   */
  autoTransitionsDue(now = this.clock.now()): Array<{ id: string; action: Action }> {
    const iso = new Date(now).toISOString();
    const due: Array<{ id: string; action: Action }> = [];
    for (const it of this.index.items.values()) {
      const pack = this.index.packOf(it);
      if (!pack?.transitions.some((t) => t.auto === true)) continue;
      const hit = dueAutoTransition(
        it.meta,
        this.daemonActor(),
        {
          now: iso,
          claim: it.claim ?? null,
          depsDone: this.depsDone(it),
          holderAway: this.holderAway(it),
          planHold: it.paused_by,
          planHoldStatus: it.paused_status,
          escalation: {
            after: this.wsr.ws.config.escalate_after,
            max: this.wsr.ws.config.max_attempts,
          },
          reviewModels: this.wsr.ws.config.review_models,
          phaseScope: {
            pack,
            inherited: it.inherited ?? [],
            nodes: this.index.items,
          },
        },
        pack,
      );
      if (hit) due.push({ id: it.meta.id, action: hit.action });
    }
    return due;
  }

  /**
   * TE-0456: perform the due automatic rows. One failing item never stalls
   * the sweep; a version conflict means another write won the race and the
   * next tick re-evaluates the fresh state.
   */
  async autoTransitions(now = this.clock.now()): Promise<string[]> {
    const done: string[] = [];
    for (const due of this.autoTransitionsDue(now)) {
      try {
        const it = this.item(due.id);
        await this.daemonPerform(due.id, it.meta.version, due.action, {
          depsDone: this.depsDone(it),
          holderAway: () => this.holderAway(this.item(due.id)),
          planHold: () => this.index.get(due.id)?.paused_by,
          planHoldStatus: () => this.index.get(due.id)?.paused_status,
        });
        done.push(due.id);
      } catch {
        // one failing item must not stall the sweep
      }
    }
    return done;
  }

  /**
   * TE-0460: the spawn sweep. A node whose type declares `spawns` fires
   * when its date-driven flag arms: one fresh item is created from the
   * template object through the same validation and id assignment as
   * propose — the actor is the daemon — and the Clock time lands in the
   * memory field as the exactly-once witness. Missed cadences never catch
   * up: the recurrence moves the effective date forward, so only the
   * latest occurrence is live. A paused node (a `pauses` status) spawns
   * nothing; its driving dates move forward in whole cadence periods
   * while it sits, so resuming never back-fills the gap. A template
   * declaring `maturity: ready` is approved at once; anything else lands
   * as a draft for the human.
   */
  async autoSpawns(now = this.clock.now()): Promise<string[]> {
    const iso = new Date(now).toISOString();
    const spawned: string[] = [];
    for (const it of [...this.index.items.values()]) {
      const pack = this.index.packOf(it);
      if (!pack) continue;
      const spec = typeSpec(pack, it.meta.type)?.spawns;
      if (!spec) continue;
      if (pack.terminal.has(it.meta.status)) continue;
      try {
        const statusSpec = pack.statuses.find((st) => st.id === it.meta.status);
        if (statusSpec?.flag === "pauses") {
          // paused: never spawn — move the firing dates past the missed
          // occurrences so a later resume re-arms only at a fresh cadence
          const skip = spawnSkipDates(it.meta, { now: iso }, pack);
          if (skip) {
            await this.store.writeNodeFields(
              it.meta.id,
              skip,
              this.daemonActor(),
              "spawn skip — paused; missed cadences moved forward",
            );
          }
          continue;
        }
        const due = dueSpawn(it.meta, { now: iso }, pack);
        if (!due) continue;
        const t = due.template;
        if (typeof t.title !== "string" || !t.title.trim()) {
          throw new ValidationError(`spawn template on ${it.meta.id} has no title`);
        }
        const maturity = t.maturity === undefined ? DRAFT_STATUS : String(t.maturity);
        if (maturity !== DRAFT_STATUS && maturity !== READY_STATUS) {
          throw new ValidationError(`spawn template on ${it.meta.id}: maturity must be draft|ready`);
        }
        // TE-0341: a recurring title collides with the still-open item of
        // the previous cadence. Naming those in relates is the declared
        // create-anyway path — the chain also documents the lineage.
        const key = titleKey(t.title);
        const prior = [...this.index.items.values()]
          .filter(
            (o) =>
              o.meta.id !== it.meta.id &&
              !pack.terminal.has(o.meta.status) &&
              titleKey(o.meta.title) === key &&
              o.meta.relates.some((r) => r === it.meta.id || r.endsWith(`:${it.meta.id}`)),
          )
          .map((o) => o.meta.id);
        const list = (k: string) =>
          Array.isArray(t[k]) ? (t[k] as unknown[]).map(String) : undefined;
        const draft = {
          type: typeof t.type === "string" ? t.type : undefined,
          title: t.title,
          project: typeof t.project === "string" ? t.project : undefined,
          summary: typeof t.summary === "string" ? t.summary : undefined,
          simple: typeof t.simple === "string" ? t.simple : undefined,
          domains: list("domains"),
          acceptance: list("acceptance"),
          touches: list(TOUCHES_FIELD),
          targets: list("targets"),
          relates: [it.meta.id, ...prior],
          tier: typeof t.tier === "string" ? (t.tier as "light" | "standard" | "heavy") : undefined,
        };
        const res = await this.propose([draft], "daemon");
        const newId = res.ids[0];
        // the witness write — one occurrence spawns exactly one item
        await this.store.writeNodeFields(
          it.meta.id,
          { [due.memoryField]: iso },
          this.daemonActor(),
          `spawned ${newId}`,
        );
        if (maturity === READY_STATUS) {
          const created = this.item(newId);
          // TE-0764: a spawned item with no App stays a draft — approval
          // is the human's gate and auto-approve does not bypass it;
          // TE-0798: the effective autonomy gates the daemon approve too
          if (this.appLinkCheck(created).holds) {
            const policy = this.dispatchItemPolicy(created);
            if (this.policyRank(policy.autonomy.value) >= this.policyRank("auto_approve")) {
              await this.daemonPerform(
                newId,
                created.meta.version,
                { type: "approve_plan" },
                this.appLinkCtx(newId),
              );
            } else {
              await this.policyRefusal(created, "approve_plan", policy, {
                need: "auto_approve",
                state: `v${created.meta.version}`,
              });
            }
          }
        }
        spawned.push(newId);
      } catch {
        // one failing schedule must not stall the sweep — a malformed
        // template surfaces as a finding instead (spawnTemplateFindings)
      }
    }
    return spawned;
  }

  /**
   * TE-0648 / D-0042: the `repeats` sweep — a node on a terminal status
   * whose cadence field is set spawns one fresh node of the same type:
   * the item's data copies across, the dates the pack names in `move`
   * shift one cadence forward, and the source node's `memory` field is
   * stamped so one node repeats exactly once. The fresh node carries an
   * empty memory, so the chain repeats again when it in turn finishes.
   * Runs on the daemon tick beside autoSpawns — a node must never create
   * inside its own transition, so the sweep does the write. A failing
   * repeat is skipped, never allowed to stall the sweep.
   */
  async autoRepeats(now = this.clock.now()): Promise<string[]> {
    const iso = new Date(now).toISOString();
    const spawned: string[] = [];
    for (const it of [...this.index.items.values()]) {
      const pack = this.index.packOf(it);
      if (!pack) continue;
      if (typeSpec(pack, it.meta.type)?.repeats === undefined) continue;
      try {
        const due = dueRepeat(it.meta, { now: iso }, pack);
        if (!due) continue;
        const res = await this.propose(
          [
            {
              type: it.meta.type,
              title: it.meta.title,
              project: it.meta.project,
              ...(typeof it.meta.summary === "string" && it.meta.summary
                ? { summary: it.meta.summary }
                : {}),
              domains: [...(it.meta.domains ?? [])],
              ...(it.meta.parent !== undefined ? { parent: it.meta.parent } : {}),
              ...(it.meta.depends_on?.length ? { depends_on: [...it.meta.depends_on] } : {}),
              relates: [it.meta.id],
              ...(it.meta.tier !== undefined
                ? { tier: it.meta.tier as "light" | "standard" | "heavy" }
                : {}),
              ...(it.meta.priority !== undefined
                ? { priority: it.meta.priority as number | string }
                : {}),
              fields: due.fields,
            },
          ],
          "daemon",
        );
        const newId = res.ids[0];
        // the witness write — this node repeats exactly once
        await this.store.writeNodeFields(
          it.meta.id,
          { [due.memoryField]: iso },
          this.daemonActor(),
          `repeated (${due.cadence}) — spawned ${newId}`,
        );
        spawned.push(newId);
      } catch {
        // a failing repeat must not stall the sweep
      }
    }
    return spawned;
  }

  /**
   * TE-0460: static template checks for every spawn node — a malformed
   * template is a te validate finding, never a silent skip. The runtime
   * validation stays propose's own; these cover the shape faults propose
   * would refuse so the human sees them before the cadence fires.
   */
  spawnTemplateFindings(ids?: ReadonlySet<string>): Finding[] {
    const out: Finding[] = [];
    for (const it of this.index.items.values()) {
      if (ids && !ids.has(it.meta.id)) continue;
      const pack = this.index.packOf(it);
      if (!pack) continue;
      const spec = typeSpec(pack, it.meta.type)?.spawns;
      if (!spec) continue;
      if (pack.terminal.has(it.meta.status)) continue;
      const rec = it.meta as unknown as Record<string, unknown>;
      const t = rec[spec.template];
      const say = (message: string) =>
        out.push({ severity: "error", kind: "type_field", item: it.meta.id, path: it.path, message });
      if (typeof t !== "object" || t === null || Array.isArray(t)) {
        say(`${it.meta.id}: the spawn template is missing or not an object`);
        continue;
      }
      const tpl = t as Record<string, unknown>;
      if (typeof tpl.title !== "string" || !tpl.title.trim()) {
        say(`${it.meta.id}: the spawn template has no title — the cadence cannot create an item`);
      }
      if (tpl.type !== undefined) {
        const tt = String(tpl.type);
        if (!typeSpec(pack, tt)) say(`${it.meta.id}: the spawn template type '${tt}' is not a declared type`);
        else if (typeSpec(pack, tt)?.spawns) say(`${it.meta.id}: the spawn template type '${tt}' itself spawns — a schedule must never spawn schedules`);
      }
      if (tpl.maturity !== undefined && ![DRAFT_STATUS, READY_STATUS].includes(String(tpl.maturity))) {
        say(`${it.meta.id}: the spawn template maturity must be draft|ready`);
      }
      for (const k of ["domains", "acceptance", TOUCHES_FIELD, "targets"]) {
        if (tpl[k] !== undefined && !Array.isArray(tpl[k])) {
          say(`${it.meta.id}: the spawn template '${k}' must be a list`);
        }
      }
    }
    return out;
  }

  /**
   * autonomy: solo — submissions whose latest peer review is `ok` and older
   * than auto_accept_after are accepted by the daemon (same local merge, never
   * a push). Key tasks, archived items, human claims and reviews the reviewer
   * flagged needs_human ("ok, but…") wait for the human; a resubmit or a
   * new review changes ai_review and so resets it.
   */
  autoAcceptDue(now = this.clock.now()): string[] {
    return [...this.index.items.values()]
      .filter((it) => {
        const at = this.autoAcceptAt(it);
        return at !== undefined && Date.parse(at) <= now;
      })
      .map((it) => it.meta.id);
  }

  /**
   * GL-0362: an ok review counts toward auto-accept (and batch accept) only
   * when its reviewer_model is not the submitter's family. When review_models
   * is set, the review must also name a reviewer_model of the right class
   * for the item's tier; a review from before the rule existed has no
   * reviewer_model and never qualifies. TE-0873: the human's recorded
   * permission is the item-scoped exception to both model rules.
   */
  modelRuleOk(it: IndexedItem): boolean {
    const m = it.meta;
    const rv = m.ai_review;
    const humanPermitted = !!rv?.human_permission;
    if (
      !humanPermitted &&
      m.submitted_model &&
      rv?.reviewer_model &&
      modelFamily(rv.reviewer_model) === modelFamily(m.submitted_model)
    ) {
      return false;
    }
    const rm = this.wsr.ws.config.review_models;
    if (!rm) return true;
    if (humanPermitted) return true;
    if (!rv?.reviewer_model) return false;
    if (tierRank(m.tier) >= tierRank(rm.deep_from_tier)) {
      return rv.reviewer_model === rm.deep;
    }
    const allowed = [rm.quick, rm.deep].filter(Boolean);
    return allowed.length === 0 || allowed.includes(rv.reviewer_model);
  }

  /**
   * The auto_accept_rules entry this item matches, or undefined when no rule
   * matches (auto_accept_after is the delay then). First match wins; every
   * condition a rule lists must match — `domains` means the item carries
   * every listed domain, `apps` that every listed App is among the item's
   * resolved Apps.
   */
  autoAcceptRule(it: IndexedItem): { rule: AutoAcceptRule; index: number } | undefined {
    const rules = this.wsr.ws.config.auto_accept_rules ?? [];
    const m = it.meta;
    for (let index = 0; index < rules.length; index++) {
      const rule = rules[index];
      if (rule.tier !== undefined && rule.tier !== m.tier) continue;
      if (rule.project !== undefined && rule.project !== m.project) continue;
      if (rule.domains?.length && !rule.domains.every((d) => m.domains.includes(d))) continue;
      if (rule.apps?.length && !rule.apps.every((a) => (it.resolved_apps ?? []).includes(a)))
        continue;
      return { rule, index };
    }
    return undefined;
  }

  /** One-line label for the UI — which rule (or the default) drives the delay. */
  autoAcceptRuleLabel(it: IndexedItem): string | undefined {
    const m = it.meta;
    const rv = m.ai_review;
    if (
      !this.policyAtLeast(it, "auto_accept") ||
      m.status !== REVIEW_STATUS ||
      rv?.verdict !== "ok" ||
      rv.needs_human ||
      m.unverified_reason ||
      m.unblocks_on === UNBLOCK_DONE ||
      m.archived ||
      m.auto_accept_off ||
      (m.tier === "heavy" && rv.reviewer_tier === "light") ||
      it.claim?.actor === "human"
    ) {
      return undefined;
    }
    // GL-0362: a review that breaks the model rule never starts auto-accept
    if (!this.modelRuleOk(it)) return "waits for you — no review by a different model";
    const hit = this.autoAcceptRule(it);
    if (!hit) return `auto_accept_after (${this.wsr.ws.config.auto_accept_after})`;
    if (hit.rule.require_verified && !this.verifiedBadge(it).ok)
      return `rule #${hit.index + 1} — waits for verified`;
    if (hit.rule.after === "never") return `rule #${hit.index + 1} — never (stays yours)`;
    const conds = [
      hit.rule.tier ? `tier: ${hit.rule.tier}` : undefined,
      hit.rule.project ? `project: ${hit.rule.project}` : undefined,
      hit.rule.domains?.length ? `domains: ${hit.rule.domains.join(", ")}` : undefined,
      hit.rule.apps?.length ? `apps: ${hit.rule.apps.join(", ")}` : undefined,
    ].filter(Boolean);
    return `rule #${hit.index + 1}${conds.length ? ` {${conds.join(", ")}}` : ""} → ${hit.rule.after}`;
  }

  /**
   * When the daemon will auto-accept this item (ISO), or undefined if it
   * won't. TE-0798: `opts.policy === false` skips the effective-autonomy
   * check — the sweep's refusal scan uses it to name the items a policy
   * holds back.
   */
  autoAcceptAt(it: IndexedItem, opts: { policy?: boolean } = {}): string | undefined {
    const cfg = this.wsr.ws.config;
    const m = it.meta;
    const rv = m.ai_review;
    if (
      (opts.policy !== false && !this.policyAtLeast(it, "auto_accept")) ||
      m.status !== REVIEW_STATUS ||
      rv?.verdict !== "ok" ||
      rv.needs_human ||
      m.unverified_reason ||
      m.unblocks_on === UNBLOCK_DONE ||
      m.archived ||
      m.auto_accept_off ||
      (m.tier === "heavy" && rv.reviewer_tier === "light") ||
      it.claim?.actor === "human"
    ) {
      return undefined;
    }
    // GL-0362: a review that breaks the model rule never starts auto-accept
    if (!this.modelRuleOk(it)) return undefined;
    const hit = this.autoAcceptRule(it);
    if (hit?.rule.require_verified && !this.verifiedBadge(it).ok) return undefined;
    if (hit?.rule.after === "never") return undefined;
    const delay = hit?.rule.after ?? cfg.auto_accept_after;
    try {
      return new Date(Date.parse(rv.reviewed_at) + parseDuration(delay)).toISOString();
    } catch {
      // a malformed `after` must never auto-accept — the human decides
      return undefined;
    }
  }

  /** Human: stop auto-accept for the current submission (a resubmit re-arms it). */
  async stopAutoAccept(id: string) {
    this.item(id);
    await this.store.annotate(id, {
      heading: "Log",
      lines: [`- ${this.clock.iso()} human stopped auto-accept`],
      metaPatch: { auto_accept_off: true },
    });
    return { meta: this.item(id).meta };
  }

  async autoAccept(now = this.clock.now()) {
    const done: string[] = [];
    // TE-0798: an item that would be due but for its effective autonomy is
    // a refused daemon move — one policy_refusal event names the source
    for (const it of this.index.items.values()) {
      const at = this.autoAcceptAt(it, { policy: false });
      if (at === undefined || Date.parse(at) > now) continue;
      const policy = this.dispatchItemPolicy(it);
      if (this.policyRank(policy.autonomy.value) < this.policyRank("auto_accept")) {
        await this.policyRefusal(it, "accept", policy, {
          need: "auto_accept",
          state: `v${it.meta.version}`,
        });
      }
    }
    for (const id of this.autoAcceptDue(now)) {
      // TE-0194: an open dependency holds the accept — the next sweep retries
      if (this.acceptBlockedDeps(this.item(id)).length) continue;
      const hit = this.autoAcceptRule(this.item(id));
      const policy = this.dispatchItemPolicy(this.item(id));
      try {
        const r = await this.accept(id, "daemon");
        if (!r.bounced?.length) {
          await this.store.annotate(id, {
            heading: "Log",
            lines: [
              `- auto-accepted after ok review (autonomy: ${policy.autonomy.value} — ${this.policySourceText(policy)}${hit ? `, auto — auto_accept_rules #${hit.index + 1}` : ""})`,
            ],
          });
          done.push(id);
        }
      } catch (e) {
        // TE-0806: one refused accept must not stall the sweep — the item
        // stays in_review and the failure is reported once per submission
        await this.autoAcceptFailed(id, (e as Error).message).catch(() => {});
      }
    }
    return done;
  }

  /**
   * TE-0806: an auto-accept that refuses leaves the item in_review — say so
   * once on its Log, keyed to the review that armed the sweep, so later
   * sweeps do not repeat the line. A resubmit with a new ok review arms a
   * new key and reports again.
   */
  private async autoAcceptFailed(id: string, message: string) {
    const it = this.item(id);
    if (it.meta.status !== REVIEW_STATUS) return;
    const key = `auto-accept failed (review ${it.meta.ai_review?.reviewed_at ?? "?"})`;
    const log = it.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    if (log.includes(key)) return;
    await this.store.annotate(id, {
      heading: "Log",
      lines: [
        `- ${this.clock.iso()} ${key}: ${message} — the item stays in review; accept or reject it by hand`,
      ],
    });
  }

  // ---- trust rules (TE-0369) ---------------------------------------------
  //
  // The human follows the same low-risk advice type again and again — after
  // trust_suggest_after followed outcomes in a row the inbox shows one
  // suggestion card with the matching auto rule's text. The daemon only
  // suggests: the human's click is the single path that writes a rule into
  // workspace.yaml (a `trust_rule` event, state on). 'not now' writes a
  // `trust_snooze` event and the card returns when the run doubles past the
  // snoozed count. An override on a ruled type raises the keep-or-off card;
  // keep and off are `trust_rule` events too — off also hides the suggestion
  // until the run doubles. Every state replays from the event log, so a
  // daemon restart changes nothing.

  /**
   * The two advice actions a rule can automate — reject, drop and answer
   * never get one. TE-0427: a lesson advice type accrues trust outcomes and
   * shows in the fold, but no automation settles lessons — a rule it
   * spawned would apply to items, so lesson types get no suggestion.
   */
  private trustRuleList(t: {
    action: string;
    item_type?: string;
  }): "auto_accept_rules" | "auto_approve_rules" | undefined {
    if (t.item_type === "lesson") return undefined;
    if (t.action === "accept") return "auto_accept_rules";
    if (t.action === "approve_plan") return "auto_approve_rules";
    return undefined;
  }

  /** The tuple key a trust suggestion, its events and a trust row share. */
  private adviceTypeKey(t: {
    action: string;
    item_type: string;
    tier: string;
    project: string;
    risk: string;
  }): string {
    return `${t.action}\n${t.item_type}\n${t.tier}\n${t.project}\n${t.risk}`;
  }

  /** The advice type in plain words for a card: "approve advice on standard tasks in teamengage". */
  private adviceTypeWords(t: { action: string; item_type: string; tier: string; project: string }): string {
    const action = t.action === "approve_plan" ? "approve" : t.action.replaceAll("_", " ");
    const bits = [`${action} advice`];
    if (t.item_type) bits.push(`on ${t.item_type}s`);
    if (t.tier && t.tier !== "unset") bits.push(`of ${t.tier} tier`);
    if (t.project) bits.push(`in ${t.project}`);
    return bits.join(" ");
  }

  /** The rule entry rendered for a card: "auto_accept_rules — tier light, any project, after 30m, only when verified". */
  private trustRuleText(list: string, rule: AutoAcceptRule): string {
    const conds = [
      rule.tier ? `tier ${rule.tier}` : "any tier",
      rule.project ? `project ${rule.project}` : "any project",
      rule.domains?.length ? `domains ${rule.domains.join(", ")}` : undefined,
      `after ${rule.after}`,
      rule.require_verified ? "only when verified" : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    return `${list} — ${conds}`;
  }

  /**
   * The rule a suggestion for this advice type writes when turned on: tier
   * and project from the type ("unset"/"" widen to a condition-less rule),
   * the workspace's own delay, and require_verified on accept rules only.
   */
  private trustRuleFor(
    t: { tier: string; project: string },
    list: "auto_accept_rules" | "auto_approve_rules",
  ): AutoAcceptRule {
    const rule: AutoAcceptRule = { after: this.wsr.ws.config.auto_accept_after };
    if (t.tier && t.tier !== "unset" && (TIERS as string[]).includes(t.tier)) {
      rule.tier = t.tier as Tier;
    }
    if (t.project) rule.project = t.project;
    if (list === "auto_accept_rules") rule.require_verified = true;
    return rule;
  }

  /** Two rule entries count as the same rule on every condition field. */
  private sameRule(a: AutoAcceptRule, b: AutoAcceptRule): boolean {
    return (
      a.tier === b.tier &&
      a.project === b.project &&
      a.after === b.after &&
      (a.require_verified ?? false) === (b.require_verified ?? false) &&
      JSON.stringify([...(a.domains ?? [])].sort()) === JSON.stringify([...(b.domains ?? [])].sort())
    );
  }

  /** The live index of `rule` in config[list], or -1 — matched by content, not position. */
  private configRuleIndex(list: "auto_accept_rules" | "auto_approve_rules", rule: AutoAcceptRule): number {
    return (this.wsr.ws.config[list] ?? []).findIndex((r) => this.sameRule(r, rule));
  }

  /**
   * Whether a config rule already automates this advice type's items — every
   * listed condition must apply to the type ("unset" tier is only covered by
   * a tier-less rule; a domains-bound rule is narrower than the type).
   */
  private ruleCoversType(rule: AutoAcceptRule, t: { tier: string; project: string }): boolean {
    if (rule.tier !== undefined && (t.tier === "unset" || rule.tier !== t.tier)) return false;
    if (rule.project !== undefined && rule.project !== t.project) return false;
    if (rule.domains?.length) return false;
    return true;
  }

  /**
   * The live config position of a ruled type's rule, or undefined — ruled
   * means the newest trust_rule event for the type is on/keep AND the
   * recorded rule still stands in the config (a hand edit unrules it).
   */
  private ruledIndex(s: TrustTypeState | undefined):
    | { list: "auto_accept_rules" | "auto_approve_rules"; index: number; rule: AutoAcceptRule }
    | undefined {
    const r = s?.rule;
    if (!r || r.state === "off" || !r.rule) return undefined;
    const list = r.list === "auto_approve_rules" ? "auto_approve_rules" : "auto_accept_rules";
    const index = this.configRuleIndex(list, r.rule);
    return index >= 0 ? { list, index, rule: r.rule } : undefined;
  }

  /**
   * The fold of trust-relevant events per advice type: the trust rows
   * (TE-0368), the newest trust_rule state, the snoozed run floor and the
   * newest override timestamp — all from the one event read.
   */
  private async trustState() {
    const { readAllEventsCached: readAllEvents } = await import("../../core/events/log.js");
    const { deriveAdviceTrust, adviceOutcomeOf } = await import("../../core/metrics/metrics.js");
    const r = await readAllEvents(join(this.wsr.ws.plansDir, "events"));
    const rows = deriveAdviceTrust(r.events);
    const byType = new Map<string, TrustTypeState>();
    const stateOf = (t: { action: string; item_type: string; tier: string; project: string; risk: string }) => {
      const key = this.adviceTypeKey(t);
      let s = byType.get(key);
      if (!s) {
        s = {};
        byType.set(key, s);
      }
      return s;
    };
    for (const e of r.events) {
      const oc = adviceOutcomeOf(e);
      if (oc) {
        if (oc.outcome === "overridden") {
          stateOf({
            action: oc.action,
            item_type: oc.item_type ?? "",
            tier: oc.tier ?? "",
            project: oc.project ?? "",
            risk: oc.risk ?? "",
          }).lastOverride = e.ts;
        }
        continue;
      }
      const a = e.data?.advice as
        | { action: string; item_type: string; tier: string; project: string; risk: string }
        | undefined;
      if (!a || typeof a.action !== "string") continue;
      if (e.action === "trust_rule") {
        const s = stateOf(a);
        s.rule = {
          state: String(e.data?.state ?? "on"),
          list: e.data?.list as string | undefined,
          index: e.data?.index as number | undefined,
          rule: e.data?.rule as AutoAcceptRule | undefined,
          ts: e.ts,
        };
        // 'off' doubles as a snooze — the suggestion returns when the run doubles
        if (typeof e.data?.run === "number") s.snoozedRun = e.data.run as number;
      } else if (e.action === "trust_snooze") {
        const s = stateOf(a);
        if (typeof e.data?.run === "number") s.snoozedRun = e.data.run as number;
      }
    }
    return { rows, byType };
  }

  /**
   * The inbox's trust cards: one suggestion per low-risk accept/approve
   * advice type whose current run of followed outcomes reached
   * trust_suggest_after. A type with a live rule — recorded or an exact
   * hand-written match — gets no suggestion; a snoozed type returns when
   * the run doubles.
   */
  async trustSuggestions(): Promise<TrustSuggestion[]> {
    const cfg = this.wsr.ws.config;
    const state = await this.trustState();
    const out: TrustSuggestion[] = [];
    for (const row of state.rows) {
      const list = this.trustRuleList(row);
      if (!list || row.risk !== "low" || row.run < cfg.trust_suggest_after) continue;
      const s = state.byType.get(this.adviceTypeKey(row));
      if (this.ruledIndex(s)) continue;
      if ((cfg[list] ?? []).some((r) => this.ruleCoversType(r, row))) continue;
      if (s?.snoozedRun !== undefined && row.run < s.snoozedRun * 2) continue;
      const rule = this.trustRuleFor(row, list);
      out.push({
        advice: {
          action: row.action,
          item_type: row.item_type,
          tier: row.tier,
          project: row.project,
          risk: row.risk,
        },
        run: row.run,
        list,
        rule,
        text: `you followed ${this.adviceTypeWords(row)} ${row.run} times in a row`,
        rule_text: this.trustRuleText(list, rule),
      });
    }
    return out;
  }

  /**
   * The keep-or-off cards: one per ruled advice type whose newest override
   * is newer than its newest rule decision. The card shows the live rule
   * index — 'keep' dismisses it, 'off' removes the rule.
   */
  async trustRuleChecks(): Promise<TrustRuleCheck[]> {
    const state = await this.trustState();
    const out: TrustRuleCheck[] = [];
    for (const row of state.rows) {
      const s = state.byType.get(this.adviceTypeKey(row));
      const ruled = this.ruledIndex(s);
      if (!ruled || !s?.rule || !s.lastOverride || s.lastOverride <= s.rule.ts) continue;
      out.push({
        advice: {
          action: row.action,
          item_type: row.item_type,
          tier: row.tier,
          project: row.project,
          risk: row.risk,
        },
        list: ruled.list,
        index: ruled.index,
        rule: ruled.rule,
        text: `you overrode ${this.adviceTypeWords(row)} — keep ${ruled.list} rule #${ruled.index + 1} or turn it off?`,
        at: s.lastOverride,
      });
    }
    return out;
  }

  /**
   * The human's answer to a trust card — the only path that writes or
   * removes a rule (the daemon suggests only, it never turns one on).
   * `on` appends the derived rule to its list in workspace.yaml (an
   * identical live rule just re-arms the on-state); `snooze` hides the
   * suggestion until the run doubles; `off` removes the live rule and
   * snoozes alike; `keep` only dismisses the override card. Yaml write and
   * event land in one commit.
   */
  async trustDecision(
    kind: "on" | "snooze" | "keep" | "off",
    advice: { action: string; item_type: string; tier: string; project: string; risk: string },
  ): Promise<Record<string, unknown>> {
    const list = this.trustRuleList(advice);
    if (!list) {
      throw new ValidationError(
        `trust: action '${advice.action}' never gets a rule — only accept and approve do`,
      );
    }
    const state = await this.trustState();
    const key = this.adviceTypeKey(advice);
    const row = state.rows.find((r) => this.adviceTypeKey(r) === key);
    const s = state.byType.get(key);

    if (kind === "snooze") {
      await this.trustWrite({
        event: {
          action: "trust_snooze",
          note: `suggestion snoozed at run ${row?.run ?? 0}`,
          data: { advice, run: row?.run ?? 0 },
        },
        commit: "te: trust suggestion snoozed",
      });
      return { snoozed: true, until_run: (row?.run ?? 0) * 2 };
    }
    if (kind === "keep") {
      const ruled = this.ruledIndex(s);
      if (!ruled) throw new ValidationError("trust: that advice type has no rule on");
      await this.trustWrite({
        event: {
          action: "trust_rule",
          note: `kept ${ruled.list} rule #${ruled.index + 1}`,
          data: { advice, state: "keep", list: ruled.list, index: ruled.index, rule: ruled.rule },
        },
        commit: "te: trust rule kept",
      });
      return { kept: true, list: ruled.list, index: ruled.index };
    }
    if (kind === "off") {
      const ruled = this.ruledIndex(s);
      if (!ruled) throw new ValidationError("trust: that advice type has no rule on");
      await this.trustWrite({
        yaml: (doc) => {
          const cur =
            (((doc.toJS() ?? {}) as Record<string, unknown>)[ruled.list] as AutoAcceptRule[] | undefined) ?? [];
          const next = cur.filter((_, i) => i !== ruled.index);
          // an emptied list drops the key — no `auto_accept_rules: []` stub
          if (next.length) doc.set(ruled.list, doc.createNode(next));
          else doc.delete(ruled.list);
        },
        event: {
          action: "trust_rule",
          note: `turned off ${ruled.list} rule #${ruled.index + 1}`,
          data: { advice, state: "off", list: ruled.list, index: ruled.index, rule: ruled.rule, run: row?.run ?? 0 },
        },
        commit: `te: trust rule off ${ruled.list} #${ruled.index + 1}`,
      });
      return { off: true, list: ruled.list, index: ruled.index };
    }
    // kind === "on": an identical live rule is re-armed without a yaml write
    const rule = this.trustRuleFor(advice, list);
    const existing = this.configRuleIndex(list, rule);
    const index = existing >= 0 ? existing : (this.wsr.ws.config[list] ?? []).length;
    await this.trustWrite({
      yaml:
        existing >= 0
          ? undefined
          : (doc) => {
              const cur =
                (((doc.toJS() ?? {}) as Record<string, unknown>)[list] as AutoAcceptRule[] | undefined) ?? [];
              doc.set(list, doc.createNode([...cur, rule]));
            },
      event: {
        action: "trust_rule",
        note: `turned on ${list} rule #${index + 1}`,
        data: { advice, state: "on", list, index, rule },
      },
      commit: `te: trust rule on ${list} #${index + 1}`,
    });
    return { on: true, list, index, already: existing >= 0 };
  }

  /**
   * One queued plans write: an optional workspace.yaml edit + one event in
   * the same commit. The in-memory config the rule match reads is refreshed
   * from the written file.
   */
  private async trustWrite(opts: {
    yaml?: (doc: YAML.Document) => void;
    event: { action: string; note: string; data: Record<string, unknown> };
    commit: string;
  }): Promise<void> {
    const machine = this.wsr.store.machine;
    await this.wsr.store.enqueue(async () => {
      const paths: string[] = [];
      if (opts.yaml) {
        const abs = join(this.wsr.ws.plansDir, "workspace.yaml");
        const doc = YAML.parseDocument(await readFile(abs, "utf8"));
        opts.yaml(doc);
        const out = doc.toString();
        await writeFileAtomic(abs, out);
        this.wsr.store.onFileWrite?.(abs, out);
        const fresh = WorkspaceConfig.parse(YAML.parse(out) ?? {});
        this.wsr.ws.config.auto_accept_rules = fresh.auto_accept_rules;
        this.wsr.ws.config.auto_approve_rules = fresh.auto_approve_rules;
        this.wsr.ws.config.trust_suggest_after = fresh.trust_suggest_after;
        paths.push("workspace.yaml");
      }
      const ev = await this.store.logEvent({
        ts: this.clock.iso(),
        actor: "human",
        action: opts.event.action,
        note: opts.event.note,
        data: opts.event.data,
      });
      this.store.onEvent?.(ev);
      paths.push(join("events", machine, eventFileName(ev.ts)));
      await this.store.commitPlanFiles(paths, opts.commit);
    });
  }

  // ---- auto-approve rules (TE-0369) ---------------------------------------
  //
  // auto_approve_rules in workspace.yaml: a matching draft with a current
  // approve advice at risk low is approved by the daemon sweep once the
  // advice is older than the rule's `after`. Key tasks, needs_human items
  // and the types the human always approves (epic, feature, idea,
  // discussion) never match — they stay human decisions.

  /**
   * The auto_approve_rules entry this item matches, or undefined when no
   * rule matches. First match wins — same condition fields as
   * autoAcceptRule.
   */
  autoApproveRule(it: IndexedItem): { rule: AutoAcceptRule; index: number } | undefined {
    const rules = this.wsr.ws.config.auto_approve_rules ?? [];
    const m = it.meta;
    for (let index = 0; index < rules.length; index++) {
      const rule = rules[index];
      if (rule.tier !== undefined && rule.tier !== m.tier) continue;
      if (rule.project !== undefined && rule.project !== m.project) continue;
      if (rule.domains?.length && !rule.domains.every((d) => m.domains.includes(d))) continue;
      if (rule.apps?.length && !rule.apps.every((a) => (it.resolved_apps ?? []).includes(a)))
        continue;
      return { rule, index };
    }
    return undefined;
  }

  /**
   * When the daemon will auto-approve this draft (ISO), or undefined —
   * a matching rule AND a current approve advice at risk low must both
   * stand; the advice's write time plus the rule's delay is the moment.
   * TE-0798: `opts.policy === false` skips the effective-autonomy check —
   * the sweep's refusal scan uses it to name the items a policy holds back.
   */
  autoApproveAt(
    it: IndexedItem,
    rec: AdviceRecord | undefined,
    opts: { policy?: boolean } = {},
  ): string | undefined {
    const m = it.meta;
    if (
      (opts.policy !== false && !this.policyAtLeast(it, "auto_approve")) ||
      m.status !== DRAFT_STATUS ||
      m.archived ||
      m.unblocks_on === UNBLOCK_DONE ||
      m.ai_review?.needs_human ||
      isContainerType(m.type) ||
      isSourceType(m.type) ||
      m.type === FEATURE_TYPE ||
      rec === undefined ||
      rec.action !== "approve_plan" ||
      rec.risk !== "low"
    ) {
      return undefined;
    }
    const hit = this.autoApproveRule(it);
    if (!hit) return undefined;
    if (hit.rule.require_verified && !this.verifiedBadge(it).ok) return undefined;
    if (hit.rule.after === "never") return undefined;
    try {
      return new Date(Date.parse(rec.at) + parseDuration(hit.rule.after)).toISOString();
    } catch {
      // a malformed `after` must never auto-approve — the human decides
      return undefined;
    }
  }

  async autoApproveDue(now = this.clock.now()): Promise<string[]> {
    const advice = await this.adviceCurrent();
    return [...this.index.items.values()]
      .filter((it) => {
        const at = this.autoApproveAt(it, advice.get(it.meta.id));
        return at !== undefined && Date.parse(at) <= now;
      })
      .map((it) => it.meta.id);
  }

  async autoApprove(now = this.clock.now()): Promise<string[]> {
    const advice = await this.adviceCurrent();
    const done: string[] = [];
    for (const it of this.index.items.values()) {
      // TE-0798: the effective autonomy gates the move — below auto_approve
      // the item is a refused daemon move and the event names the source
      const at = this.autoApproveAt(it, advice.get(it.meta.id), { policy: false });
      if (at === undefined || Date.parse(at) > now) continue;
      const policy = this.dispatchItemPolicy(it);
      if (this.policyRank(policy.autonomy.value) < this.policyRank("auto_approve")) {
        await this.policyRefusal(it, "approve_plan", policy, {
          need: "auto_approve",
          state: `v${it.meta.version}`,
        });
        continue;
      }
      const id = it.meta.id;
      const hit = this.autoApproveRule(it);
      try {
        // TE-0767: union the resolved Apps' domains before the status
        // moves; re-read the version setDomains may have bumped.
        await this.syncAppDomains(id);
        const cur = this.item(id);
        // TE-0764: a draft with no App stays a draft — approval is the
        // human's gate and auto-approve does not bypass it
        if (!this.appLinkCheck(cur).holds) continue;
        // the domain union can tighten the policy — re-check on the fresh item
        const curPolicy = this.dispatchItemPolicy(cur);
        if (this.policyRank(curPolicy.autonomy.value) < this.policyRank("auto_approve")) {
          await this.policyRefusal(cur, "approve_plan", curPolicy, {
            need: "auto_approve",
            state: `v${cur.meta.version}`,
          });
          continue;
        }
        await this.daemonPerform(
          id,
          cur.meta.version,
          { type: "approve_plan" },
          this.appLinkCtx(id),
        );
        await this.store.annotate(id, {
          heading: "Log",
          lines: [
            `- auto-approved after low-risk approve advice (autonomy: ${policy.autonomy.value} — ${this.policySourceText(policy)}, auto — auto_approve_rules #${(hit?.index ?? 0) + 1})`,
          ],
        });
        done.push(id);
      } catch {
        // a draft that moved between the scan and here is skipped — the next sweep retries
      }
    }
    return done;
  }

  /**
   * auto_archive_after (workspace.yaml, unset = off): items that have been
   * done or dropped for longer than the duration are archived by the daemon
   * on its sweep. A starred item is never archived by rule; an already
   * archived or still claimed one is skipped. Items older than this feature
   * have no finished_at — meta.updated is the (safe, later) fallback.
   */
  autoArchiveDue(now = this.clock.now()): string[] {
    const cfg = this.wsr.ws.config;
    if (!cfg.auto_archive_after) return [];
    const ms = parseDuration(cfg.auto_archive_after);
    return [...this.index.items.values()]
      .filter((it) => {
        const m = it.meta;
        if (m.archived || m.star_color || it.claim) return false;
        // TE-0817: a standing type's terminal state is in/out of use —
        // never finished work the sweep may file away
        if (standingNode(this.index.packOf(it) ?? PACK, it)) return false;
        if (!isTerminal(m.status)) return false;
        const since = Date.parse(m.finished_at ?? m.updated ?? "");
        return !Number.isNaN(since) && since + ms <= now;
      })
      .map((it) => it.meta.id);
  }

  async autoArchive(now = this.clock.now()) {
    const done: string[] = [];
    for (const id of this.autoArchiveDue(now)) {
      try {
        const it = this.item(id);
        await this.daemonPerform(id, it.meta.version, {
          type: "archive",
          reason: "auto_archive_after",
        });
        done.push(id);
      } catch {
        // one failing item must not stall the sweep (e.g. a stale claim)
      }
    }
    return done;
  }

  /**
   * Plans finish themselves: an epic whose derived plan_state is `done` —
   * every part done or dropped, no open problem under it — gets `status:
   * done` from the daemon sweep (plan_auto_done). A sub-plan's own status
   * never counts, so a plan marked done by hand with unfinished parts
   * still waits.
   */
  autoCompletePlansDue(): string[] {
    return [...this.index.items.values()]
      .filter((it) => {
        const m = it.meta;
        return (
          isContainerType(m.type) &&
          !isTerminal(m.status) &&
          this.index.planState(m.id) === DONE_STATUS
        );
      })
      .map((it) => it.meta.id);
  }

  async autoCompletePlans() {
    const done: string[] = [];
    for (const id of this.autoCompletePlansDue()) {
      try {
        const it = this.item(id);
        await this.daemonPerform(id, it.meta.version, {
          type: "plan_auto_done",
        });
        done.push(id);
        // with auto_archive_after set, a plan that finishes also has its
        // finished parts archived — the starred and the claimed keep
        // their place
        if (this.wsr.ws.config.auto_archive_after) {
          for (const cid of this.index.descendants(id)) {
            const c = this.index.get(cid);
            if (!c || c.meta.archived || c.meta.star_color || c.claim) continue;
            try {
              await this.daemonPerform(cid, c.meta.version, {
                type: "archive",
                reason: "plan finished",
              });
            } catch {
              // a part that refuses to archive never blocks the plan
            }
          }
        }
      } catch {
        // one failing epic must not stall the sweep
      }
    }
    return done;
  }

  /**
   * Sources finish themselves: an idea or discussion whose derived
   * idea_state is `done` — one or more live referrers, every one done —
   * gets `status: done` from the daemon sweep (source_auto_done), so the
   * archive sweep and the UI treat it as finished. A source with no live
   * referrer yet is left for the planner.
   */
  autoCompleteSourcesDue(): string[] {
    return [...this.index.items.values()]
      .filter((it) => {
        const m = it.meta;
        return (
          isSourceType(m.type) &&
          !isTerminal(m.status) &&
          it.idea_state === DONE_STATUS
        );
      })
      .map((it) => it.meta.id);
  }

  async autoCompleteSources() {
    const done: string[] = [];
    for (const id of this.autoCompleteSourcesDue()) {
      // TE-0299: the version is read outside the write queue — a queued
      // write (the lifecycle sweep, another perform) may move it; retry once
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const it = this.item(id);
          if (isTerminal(it.meta.status)) break;
          await this.daemonPerform(id, it.meta.version, {
            type: "source_auto_done",
          });
          done.push(id);
          break;
        } catch (e) {
          // one failing source must not stall the sweep
          if (!(e instanceof ConflictError)) break;
        }
      }
    }
    return done;
  }

  /**
   * TE-0207: claims nobody handles — an agent claim on this machine whose
   * last_seen is older than auto_release_after is due, whether the holder
   * session is dead or just never touches the item. A claim held by a
   * running dispatcher child (heldIds) is never due; claims on other
   * machines are kept. TE-0346 (D-0156): an in-review item keeps its claim
   * too — the submitter's claim pins the worktree accept merges — unless
   * the claim is provably another actor's: a dead holder whose declared
   * model differs from meta.submitted_model, the same submitter key
   * machine.ts derives. `auto_release_after` defaults to 2h; "0" (or 0ms)
   * disables the sweep.
   *
   * TE-0423: a claim with a dead holder releases on the shorter
   * dead_session_release_after — any dead-holder claim, not only
   * dispatch-spawned ones — once the daemon can say how the holder died:
   * the session (or its tombstone) exists and is not live, or the holder
   * id survived in the dispatcher's persisted minted ids (`dispatchMinted`
   * — that still tells after a restart emptied the registry and the
   * tombstones with it). The release note names the cause ("pid gone" /
   * "last_seen stale"). A claim the daemon knows nothing about — the
   * holder was never seen here and dispatch never minted it — keeps
   * auto_release_after as its only bound.
   */
  autoReleaseDue(
    now = this.clock.now(),
    heldIds?: ReadonlySet<string>,
    dispatchMinted?: (holder: string) => boolean,
  ): string[] {
    return this.releaseDueDetail(now, heldIds, dispatchMinted).map((d) => d.claim.item);
  }

  private releaseDueDetail(
    now: number,
    heldIds?: ReadonlySet<string>,
    dispatchMinted?: (holder: string) => boolean,
  ): Array<{ claim: Claim; cause: SweepCause }> {
    const cfg = this.wsr.ws.config;
    // auto_release_after "0" switches the whole sweep off — the early
    // dead-holder bound rides inside it
    const autoMs =
      cfg.auto_release_after && cfg.auto_release_after !== "0"
        ? parseDuration(cfg.auto_release_after)
        : 0;
    if (autoMs <= 0) return [];
    const deadMs =
      cfg.dead_session_release_after && cfg.dead_session_release_after !== "0"
        ? parseDuration(cfg.dead_session_release_after)
        : 0;
    const out: Array<{ claim: Claim; cause: SweepCause }> = [];
    for (const c of this.index.claims.values()) {
      if (heldIds?.has(c.item)) continue;
      if (c.actor !== "agent" || c.machine !== this.wsr.store.machine) continue;
      const it = this.index.items.get(c.item);
      const ageMs = now - Date.parse(c.last_seen);
      // probe liveness first — the probe prunes a dead session — then read
      // the live record or its tombstone: either one is "session info",
      // and a pid on it tells the death was the process, not silence
      const live = this.sessions.isLive(c.holder, now);
      const sess = this.sessions.get(c.holder) ?? this.sessions.endedSession(c.holder);
      const deadEarly =
        deadMs > 0 &&
        ageMs > deadMs &&
        !live &&
        (sess !== undefined || (dispatchMinted?.(c.holder) ?? false));
      const staleAuto = autoMs > 0 && ageMs > autoMs;
      if (!deadEarly && !staleAuto) continue;
      if (it?.meta.status === REVIEW_STATUS) {
        // the holder's key is its declared model — stored on the claim at
        // claim time so a dead session still tells; unknown model means
        // the claim is assumed the submitter's and stays
        const holderModel = typeof c.model === "string" ? c.model : sess?.model;
        if (
          live ||
          holderModel === undefined ||
          holderModel === (it.meta.submitted_model ?? c.holder.split("@")[0])
        ) {
          continue;
        }
      } else if (it?.meta.status === READY_STATUS) {
        // TE-0808: a claim can outlive its item's return to ready — from
        // ready the agent API refuses log, release, claim and handoff, so
        // the claim wedges the item and only the sweep can free it. A live
        // holder keeps it; a dead one releases back to ready like any
        // other dead claim
        if (live) continue;
      } else if (it?.meta.status !== PROGRESS_STATUS && it?.meta.status !== AWAIT_STATUS) {
        continue;
      }
      out.push({
        claim: c,
        cause: deadEarly
          ? sess?.pid !== undefined
            ? "pid gone"
            : "last_seen stale"
          : live
            ? "idle"
            : "dead",
      });
    }
    return out;
  }

  /**
   * TE-0805: the commits a swept claim left unsubmitted, per repo the
   * item's Touches name. A commit belongs to the item when its subject
   * starts with the id, when it sits on one of the item's te/<ID>
   * branches outside the base, or when a verify record names its sha —
   * commit time alone never counts (the checkout is shared). Evidence
   * commits are already submitted; uncommitted changes are never
   * reported; a git failure just skips that repo.
   */
  private async strandedCommits(
    it: IndexedItem,
  ): Promise<Array<{ repo: string; sha: string }>> {
    const id = it.meta.id;
    const submitted = new Map<string, string[]>();
    for (const c of evidenceCommits(it)) {
      submitted.set(c.repo, [...(submitted.get(c.repo) ?? []), ...c.shas]);
    }
    const isSubmitted = (repo: string, sha: string) =>
      (submitted.get(repo) ?? []).some((s) => sha.startsWith(s) || s.startsWith(sha));
    const found = new Map<string, { repo: string; sha: string }>();
    const add = (repo: string, sha: string) => {
      const full = sha.trim().toLowerCase();
      if (!/^[0-9a-f]{7,40}$/.test(full) || isSubmitted(repo, full)) return;
      found.set(`${repo}@${full}`, { repo, sha: full.slice(0, 10) });
    };
    const repos = [
      ...new Set(
        (await this.touchesOf(it))
          .map((t) => t.repo)
          .filter((r): r is string => Boolean(r)),
      ),
    ];
    const verifyShas = [
      ...new Set(this.verifyOf(it).map((r) => r.commit).filter((c) => c !== "")),
    ];
    const idRe = new RegExp(
      `^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9A-Za-z])`,
    );
    for (const name of repos) {
      const dir = this.repoDir(name);
      if (!dir || !(await isRepo(dir).catch(() => false))) continue;
      try {
        // subject starts with the item id — searched across every ref
        const log = await git(
          dir,
          ["log", "--all", "--fixed-strings", `--grep=${id}`, "--format=%H%x1f%s"],
          { timeoutMs: 20_000 },
        ).catch(() => "");
        for (const line of log.split("\n")) {
          const [sha, subject = ""] = line.split("\x1f");
          if (sha && idRe.test(subject.trim())) add(name, sha);
        }
        // on the item's te/<ID> branch and not on the base branch
        const base = this.waitBaseRef(name, dir);
        if (base) {
          const branches = (this.gitProbe(dir, [
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads/te/",
          ]) ?? "")
            .split("\n")
            .map((b) => b.trim())
            .filter((b) => b === `te/${id}` || b.startsWith(`te/${id}-`));
          for (const branch of branches) {
            const revs = await git(dir, ["rev-list", branch, "--not", base], {
              timeoutMs: 20_000,
            }).catch(() => "");
            for (const sha of revs.split("\n")) add(name, sha);
          }
        }
        // a sha a verify record of the item names
        for (const sha of verifyShas) {
          const resolves = await revParse(dir, `${sha}^{commit}`).then(
            () => true,
            () => false,
          );
          if (resolves) add(name, sha);
        }
      } catch {
        // one repo's git failure never stalls the sweep
      }
    }
    return [...found.values()];
  }

  async autoRelease(
    now = this.clock.now(),
    heldIds?: ReadonlySet<string>,
    dispatchMinted?: (holder: string) => boolean,
  ) {
    const done: Array<{
      id: string;
      holder: string;
      why: string;
      ageMin: number;
      cause?: SweepCause;
    }> = [];
    for (const due of this.releaseDueDetail(now, heldIds, dispatchMinted)) {
      const id = due.claim.item;
      try {
        const it = this.item(id);
        const claim = it.claim;
        const holder = claim?.holder ?? "?";
        const live = claim ? this.sessions.isLive(claim.holder) : false;
        const ageMin = claim
          ? Math.max(0, Math.round((now - Date.parse(claim.last_seen)) / 60_000))
          : 0;
        const early = due.cause === "pid gone" || due.cause === "last_seen stale";
        const causeText = early ? ` (${due.cause})` : "";
        if (it.meta.status === REVIEW_STATUS || it.meta.status === READY_STATUS) {
          // TE-0346: no pack row covers releasing a claim on an in-review
          // item — the sweep drops the claim file directly and never runs
          // cleanup_work: the item's paths may be the standing
          // submission's own worktree. TE-0808: a ready item is already
          // where release would send it, so its dead claim drops the same
          // way — no status change, the worktree and branch stay
          await this.store.dropClaim(
            id,
            `te: ${id} claim swept — ${it.meta.status === REVIEW_STATUS ? "dead non-submitter" : "dead"} holder ${holder}${causeText}, last touch ${ageMin}m ago`,
          );
        } else {
          // perform alone — unlike ops.release there is no cleanup_work: the
          // worktree and the branch stay for whoever claims the item next
          await this.daemonPerform(id, it.meta.version, {
            type: "release",
            note: `claim swept — ${live ? "idle" : "dead"} holder ${holder}${causeText}, last touch ${ageMin}m ago`,
          });
        }
        await this.store.logEvent({
          ts: new Date(now).toISOString(),
          actor: "daemon",
          item: id,
          action: "claim_swept",
          note: `${live ? "idle" : "dead"} holder ${holder}${causeText}, last touch ${ageMin}m ago`,
        });
        // TE-0805: name the commits the swept claim left unsubmitted —
        // the next claimant reads them in the Log instead of digging
        try {
          const stranded = await this.strandedCommits(it);
          if (stranded.length) {
            await this.store.annotate(id, {
              heading: "Log",
              lines: stranded.map(
                (s) =>
                  `- ${this.clock.iso()} daemon stranded commit ${s.repo}@${s.sha} — submit pending`,
              ),
              actor: this.daemonActor(),
            });
          }
        } catch {
          // naming stranded commits never stalls the sweep
        }
        done.push({
          id,
          holder,
          why: live ? "idle" : "dead",
          ageMin,
          ...(early ? { cause: due.cause } : {}),
        });
      } catch {
        // one failing release must not stall the sweep
      }
    }
    return done;
  }

  /**
   * Claim files on finished (done/dropped) items — orphaned locks a sync or
   * a missed delete left behind (TE-0192). `te validate` reports them as
   * claim_on_done; the sweep removes them. Machine does not matter: a lock
   * on a finished item is garbage on every machine.
   */
  orphanedClaims(): string[] {
    return [...this.index.claims.values()]
      .filter((c) => {
        const st = this.index.items.get(c.item)?.meta.status;
        return isTerminal(st);
      })
      .map((c) => c.item);
  }

  async dropOrphanedClaims() {
    const done: string[] = [];
    for (const id of this.orphanedClaims()) {
      try {
        const it = this.item(id);
        const claim = it.claim;
        await this.daemonPerform(id, it.meta.version, {
          type: "drop_orphan_claim",
        });
        // the work stays: branches kept, only the lock and its worktree go
        if (claim) await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
        done.push(id);
      } catch {
        // one failing item must not stall the sweep
      }
    }
    return done;
  }

  // ---- human writes -------------------------------------------------------

  /**
   * One human batch action over the ids the UI has in view (GL-0316). The
   * daemon re-checks every id, so a stale view can never act on the wrong
   * item: accept needs an ok AI review without needs_human (a stopped
   * auto-accept keeps its item too), approve needs draft, archive needs
   * done/dropped. With `plan`, approve targets the plan's draft children and
   * `ids` — when sent — only limits that set. What refused is returned
   * skipped, never thrown.
   *
   * TE-0365: reject, drop and answer join the ops for the advice page's
   * one-click apply — answer takes `{id, option}` pairs and records the
   * option as the answer. An item whose advice for the requested op went
   * stale (its status or version moved since the recommendation was
   * written) is skipped and named; the stale record stays put (SC-08) and
   * the human re-runs `te advise` for a fresh one. A stale record for a
   * different action never gates the call — that advice is void, not this
   * op's, so a done item's old accept advice cannot block its archive.
   */
  async batch(
    op: "accept" | "approve" | "archive" | "reject" | "drop" | "answer",
    body: { ids?: string[]; plan?: string; pairs?: { id: string; option: string }[] },
  ): Promise<{ done: string[]; skipped: { id: string; reason: string }[] }> {
    let ids = (body.ids ?? []).map((s) => s.toUpperCase());
    if (op === "approve" && body.plan) {
      const pid = body.plan.toUpperCase();
      const parts = (this.index.get(pid)?.children ?? []).filter(
        (cid) => this.index.get(cid)?.meta.status === DRAFT_STATUS,
      );
      ids = ids.length ? parts.filter((id) => ids.includes(id)) : parts;
    }
    const work =
      op === "answer"
        ? (body.pairs ?? []).map((p) => ({ id: String(p.id).toUpperCase(), option: p.option }))
        : ids.map((id) => ({ id, option: undefined as string | undefined }));
    // the advice action a batch op applies — approve_plan is the kernel name
    const adviceAction = op === "approve" ? "approve_plan" : op;
    const advice = await this.adviceLatest();
    const done: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const { id, option } of work) {
      try {
        const it = this.item(id);
        const m = it.meta;
        const rec = advice.get(m.id);
        const stale = rec !== undefined && (rec.status !== m.status || rec.version !== m.version);
        if (stale && rec.action === adviceAction) {
          skipped.push({
            id,
            reason: `advice is stale — written at ${rec.status} v${rec.version}; run te advise --run again`,
          });
          continue;
        }
        // a current record for this op hands its reason to reject and drop
        const current = rec && !stale && rec.action === adviceAction ? rec : undefined;
        if (op === "accept") {
          if (m.status !== REVIEW_STATUS) {
            skipped.push({ id, reason: `not in_review (${m.status})` });
            continue;
          }
          if (m.ai_review?.verdict !== "ok") {
            skipped.push({ id, reason: "no ok AI review" });
            continue;
          }
          if (m.ai_review.needs_human) {
            skipped.push({ id, reason: "needs_human review" });
            continue;
          }
          if (m.auto_accept_off) {
            skipped.push({ id, reason: "auto-accept stopped" });
            continue;
          }
          if (!this.modelRuleOk(it)) {
            skipped.push({ id, reason: "no review by a different model" });
            continue;
          }
          await this.accept(id);
        } else if (op === "approve") {
          await this.approve(id);
        } else if (op === "archive") {
          if (!isTerminal(m.status)) {
            skipped.push({ id, reason: `not finished (${m.status})` });
            continue;
          }
          await this.archive(id);
        } else if (op === "reject") {
          await this.reject(id, current?.reason);
        } else if (op === "drop") {
          await this.drop(id, current?.reason);
        } else {
          if (!option?.trim()) {
            skipped.push({ id, reason: "answer needs a non-empty option" });
            continue;
          }
          await this.answer(id, option);
        }
        done.push(id);
      } catch (e) {
        skipped.push({ id, reason: (e as Error).message });
      }
    }
    return { done, skipped };
  }

  /**
   * TE-0427: the lesson batch ops — one advice-page button per action on the
   * lessons group. `lesson_accept` writes each candidate into
   * lessons/<domain>.md (its source item becomes the basis), `lesson_drop`
   * rejects it, `lesson_merge` folds it into the named existing line — the
   * target comes from the pair's option (`#<domain>:<line>` or `<line>`),
   * which the merge advice record already carries. One line per op, one
   * lesson_settle event per candidate — plus an advice_outcome event when a
   * current lesson advice stands, so the type feeds the trust fold.
   */
  async batchLesson(
    op: "lesson_accept" | "lesson_merge" | "lesson_drop",
    body: { ids?: string[]; pairs?: { id: string; option: string }[] },
  ): Promise<{ done: string[]; skipped: { id: string; reason: string }[] }> {
    const work =
      op === "lesson_merge"
        ? (body.pairs ?? []).map((p) => ({ ref: String(p.id), option: p.option }))
        : (body.ids ?? []).map((s) => ({ ref: String(s), option: undefined as string | undefined }));
    const advice = await this.adviceLatest();
    const done: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const { ref, option } of work) {
      const n = parseLessonRef(ref) ?? (/^\d+$/.test(ref.trim()) ? Number(ref) : undefined);
      if (n === undefined) {
        skipped.push({ id: ref, reason: `not a lesson ref — use lesson:<n> or <n>` });
        continue;
      }
      const id = `lesson:${n}`;
      try {
        const rec = advice.get(id);
        const applied = op.slice("lesson_".length) as "accept" | "merge" | "drop";
        if (op === "lesson_accept") await this.settleLesson(n, "approved");
        else if (op === "lesson_drop") await this.settleLesson(n, "rejected");
        else await this.mergeLesson(n, option);
        if (rec) await this.recordLessonOutcome(n, rec, applied);
        done.push(id);
      } catch (e) {
        skipped.push({ id, reason: (e as Error).message });
      }
    }
    return { done, skipped };
  }

  /**
   * TE-0427: one `advice_outcome` event for a settled lesson that held a
   * current recommendation — the same fold item advice feeds, with
   * item_type "lesson" so the type shows in te metrics' advice table and
   * never collides with item types a rule can automate.
   */
  private async recordLessonOutcome(
    n: number,
    rec: AdviceRecord,
    applied: "accept" | "merge" | "drop",
  ): Promise<void> {
    const outcome = applied === rec.action ? "followed" : "overridden";
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      action: "advice_outcome",
      note: `${outcome} — advised ${rec.action} on lesson:${n}, did ${applied}`,
      data: {
        advice: {
          action: rec.action,
          applied,
          outcome,
          risk: rec.risk,
          item_type: "lesson",
          tier: "unset",
          project: "",
        },
      },
    });
  }

  /**
   * TE-0427: the human approves a merge — the candidate folds into the named
   * existing line. updateLesson refreshes that line's date and provenance
   * (one line, not two); the candidate settles as approved because its
   * content landed inside it. Nothing is appended.
   */
  async mergeLesson(n: number, option?: string): Promise<Record<string, unknown>> {
    const plansDir = this.wsr.ws.plansDir;
    const p = await pendingLesson(plansDir, n);
    if (!p) throw new NotFoundError(`no pending lesson #${n}`);
    const target = parseLessonLineRef(option, p.domain);
    if (!target) {
      throw new TeError(
        "USAGE",
        `lesson #${n}: merge needs the target line — '#<domain>:<line>' or '<line>'`,
      );
    }
    if (target.line > (await readLessons(plansDir, target.domain)).length) {
      throw new NotFoundError(`no lesson ${target.line} for #${target.domain}`);
    }
    await updateLesson(plansDir, target.domain, target.line, p.by, this.clock.iso(), {
      machine: this.wsr.store.machine,
      basis: p.source
        ? { kind: "item", ref: p.source }
        : { kind: "record", ref: `pending-lesson:${n}` },
    });
    await settlePendingLesson(plansDir, n, "approved");
    await this.store.logEvent({
      ts: this.clock.iso(),
      actor: "human",
      ...(p.source ? { item: p.source } : {}),
      action: "lesson_settle",
      note: `#${p.domain} lesson candidate #${n} merged into #${target.domain}:${target.line}`,
      data: {
        n,
        domain: p.domain,
        verdict: "merged",
        into: `${target.domain}:${target.line}`,
        by: p.by,
        at: p.at,
      },
    });
    return { pending: n, verdict: "merged", domain: p.domain, into: `${target.domain}:${target.line}` };
  }

  /**
   * The inbox's lesson promote cards (TE-0430): one suggestion per accepted
   * lesson whose sightings — the line itself plus every duplicate that
   * merged into it — reached lesson_promote_after. A sighting marked
   * promoted or dismissed stays off, and a guideline that already names
   * the lesson's `#<domain>:<n>` ref suppresses the suggestion whether the
   * human wrote the doc or the tool did.
   */
  async lessonPromotions(): Promise<LessonPromotion[]> {
    const plansDir = this.wsr.ws.plansDir;
    if (this.guidelineDocType() === undefined) return []; // no pack can express the rule doc
    const after = this.wsr.ws.config.lesson_promote_after;
    const sightings = await readLessonSightings(plansDir);
    const out: LessonPromotion[] = [];
    for (const s of sightings.values()) {
      if (s.promoted !== undefined || s.dismissed === true) continue;
      if (s.repeats + 1 < after) continue;
      const entries = await liveLessonEntries(plansDir, s.domain);
      const hit = entries.find(
        (e) => sightings.get(`${normalizeDomain(s.domain)}\n${lessonKey(e.rec.body)}`) === s,
      );
      if (!hit) continue; // the lesson left the file — the stale sighting stays inert
      const ref = `#${s.domain}:${hit.n}`;
      if (this.lessonHasGuideline(ref)) continue;
      out.push({
        domain: s.domain,
        n: hit.n,
        ref,
        text: lessonTextOf(liveBody(hit.rec)),
        sightings: s.repeats + 1,
        sources: s.sources,
        at: s.at,
      });
    }
    return out;
  }

  /**
   * The pack type a promoted lesson writes: the loaded type whose `files:`
   * glob ends in `.guideline.md` — the pack's rule-document surface, named
   * by its file convention, never by its id.
   */
  private guidelineDocType(): { pack: Pack; type: Pack["types"][number] } | undefined {
    for (const p of loadWorkspacePacks(this.wsr.ws.plansDir).packs.values()) {
      const t = p.types.find((ty) => ty.files !== undefined && ty.files.endsWith(".guideline.md"));
      if (t) return { pack: p, type: t };
    }
    return undefined;
  }

  /** The dir the doc type's `files:` glob names — `guidelines/x.*.md` → `guidelines`. */
  private docDirOf(files: string): string {
    const lit = files.slice(0, files.search(/[*?]/) === -1 ? files.length : files.search(/[*?]/));
    const cut = lit.lastIndexOf("/");
    return cut === -1 ? "." : lit.slice(0, cut);
  }

  /** The file suffix the doc type's glob gives a written doc — `*.guideline.md` → `.guideline.md`. */
  private docSuffixOf(files: string): string {
    return basename(files).replace(/^[*?]+/, "");
  }

  /**
   * The derivation field on the rule-doc type: its one declared ref
   * relation that names no target type and carries no instance data — the
   * provenance list (source refs plus the lesson ref), not a scope edge.
   */
  private derivationFieldOf(gt: { pack: Pack; type: Pack["types"][number] }): string | undefined {
    const fields = new Set(gt.type.fields ?? Object.keys(gt.pack.fields));
    const plain = (gt.pack.relations ?? []).filter(
      (r) =>
        fields.has(r.field) &&
        !(r.to?.length) &&
        r.instance_fields === undefined &&
        (r.inherits?.length ?? 0) === 0 &&
        r.resolve === undefined &&
        r.match === undefined,
    );
    return plain.length === 1 ? plain[0].field : undefined;
  }

  /** True when an indexed rule doc names the lesson ref in a stored field. */
  private lessonHasGuideline(ref: string): boolean {
    for (const it of this.index.items.values()) {
      if (!it.path.endsWith(".guideline.md")) continue;
      for (const f of it.stored_fields ?? []) {
        if (metaRefs(it.meta, f).includes(ref)) return true;
      }
    }
    return false;
  }

  /**
   * The human settles a promote suggestion (TE-0430): approved writes
   * `guidelines/<slug>.guideline.md` in the task folder — the type's
   * initial status, the derivation refs the pack names (the lesson's
   * `#<domain>:<n>` ref plus the sighting's source items) — and marks the
   * sighting promoted so the suggestion never returns. Rejected only marks
   * it dismissed. A lesson that already has a guideline refuses instead of
   * writing a second.
   */
  async promoteLesson(domain: string, line: number, verdict: "approved" | "rejected") {
    const plansDir = this.wsr.ws.plansDir;
    const d = normalizeDomain(domain);
    const entries = await liveLessonEntries(plansDir, d);
    const e = entries.find((x) => x.n === line);
    if (!e) throw new NotFoundError(`no lesson ${line} for #${d}`);
    const ref = `#${d}:${line}`;
    if (verdict === "approved" && this.lessonHasGuideline(ref)) {
      throw new InvalidError(`lesson ${ref} already has a guideline — nothing written`);
    }
    const now = this.clock.iso();
    if (verdict === "rejected") {
      await settleLessonSighting(plansDir, d, e.rec.body, { dismissed: true });
      await this.store.logEvent({
        ts: now,
        actor: "human",
        action: "lesson_promote",
        note: `dismissed the rule-doc suggestion for ${ref}`,
        data: { domain: d, line, verdict: "rejected" },
      });
      return { ref, verdict: "rejected" };
    }
    const gt = this.guidelineDocType();
    if (gt === undefined) {
      throw new InvalidError("lesson promote needs a pack type whose files are *.guideline.md");
    }
    const derivField = this.derivationFieldOf(gt);
    return this.store.enqueue(async () => {
      const sighting = await settleLessonSighting(plansDir, d, e.rec.body, {});
      const text = lessonTextOf(liveBody(e.rec));
      const title = text.split(/\s+/).slice(0, 8).join(" ") || `lesson ${d} ${line}`;
      const taskFolder = taskFolderOf(plansDir);
      const dirRel = this.docDirOf(gt.type.files!);
      const suffix = this.docSuffixOf(gt.type.files!);
      const dir = join(taskFolder, dirRel);
      const slug = this.nextGuidelineSlug(dir, suffix, title, `${d}-${line}`);
      const sources = sighting?.sources ?? [];
      const abs = join(dir, `${slug}${suffix}`);
      const meta = {
        id: slug,
        title,
        status: initialStatusOf(gt.pack, gt.type.id),
        version: 1,
        ...(derivField !== undefined ? { [derivField]: [ref, ...sources] } : {}),
      };
      mkdirSync(dir, { recursive: true });
      writeFileSync(abs, `${emitFrontmatter(meta)}# ${title}\n\n${text}\n`);
      try {
        await git(plansDir, ["add", "--", relative(plansDir, abs)]);
      } catch {
        /* staging is best-effort — the next task-folder commit sweeps it */
      }
      await settleLessonSighting(plansDir, d, e.rec.body, { promoted: slug });
      await this.store.logEvent({
        ts: now,
        actor: "human",
        action: "lesson_promote",
        note: `lesson ${ref} → rule doc ${slug} (${meta.status})`,
        data: { domain: d, line, verdict: "approved", guideline: slug, sightings: (sighting?.repeats ?? 0) + 1 },
      });
      await this.index.upsertFile(abs);
      return { ref, verdict: "approved", guideline: slug, file: relative(taskFolder, abs) };
    });
  }

  /**
   * A unique doc slug for a promoted lesson (TE-0430): the lesson-text
   * slug, `-2`, `-3`… on a collision, the `d-n` fallback when the text
   * slugs to nothing.
   */
  private nextGuidelineSlug(dir: string, suffix: string, title: string, fallback: string): string {
    const base =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50)
        .replace(/-+$/g, "") || `lesson-${fallback}`;
    for (let i = 0; ; i += 1) {
      const slug = i === 0 ? base : `${base}-${i + 1}`;
      if (!existsSync(join(dir, `${slug}${suffix}`))) return slug;
    }
  }

  /**
   * TE-0765: the human's one-step approval fix — `te approve --app` /
   * `--cross-cutting` (and the web approve dialog's body fields) write the
   * item's Touches line, then the normal approve runs. Only an empty or
   * TBD Touches takes the write: an item that already names entries is
   * refused and pointed at the Touches line. `--app` names Apps by any of
   * their keys (id, repo, alias — case converts to the stored key's own
   * case); an unknown name refuses with the nearest App. Both options
   * together, or a cross-cutting mark with no reason, refuse. The write
   * lands through store.setTouchesAtApproval, which logs
   * 'human set Touches at approval: …' on the item.
   */
  private async approveAppFix(
    id: string,
    fix: { app?: unknown; crossCutting?: unknown },
  ): Promise<void> {
    const it = this.item(id);
    if (fix.app !== undefined && typeof fix.app !== "string" && !Array.isArray(fix.app)) {
      throw new ValidationError("approve: --app takes an App id or a list of them");
    }
    const names = (
      Array.isArray(fix.app)
        ? fix.app
        : typeof fix.app === "string"
          ? fix.app.split(",")
          : []
    )
      .map((s) => String(s).trim())
      .filter(Boolean);
    const reason =
      typeof fix.crossCutting === "string" ? fix.crossCutting.trim() : "";
    if (fix.crossCutting !== undefined && typeof fix.crossCutting !== "string") {
      throw new ValidationError("approve: --cross-cutting takes a reason string");
    }
    if (names.length && fix.crossCutting !== undefined) {
      throw new ValidationError("approve: give --app or --cross-cutting, not both");
    }
    if (!names.length && fix.crossCutting === undefined) {
      throw new ValidationError("approve: --app <id> or --cross-cutting <reason> is required");
    }
    if (fix.crossCutting !== undefined && !reason) {
      throw new ValidationError("approve: --cross-cutting needs a reason");
    }
    const current = it.meta.touches ?? [];
    if (current.length) {
      throw new ValidationError(
        `approve: ${id} already names Touches (${current.join("; ")}) — ` +
          `edit the **Touches:** line instead of --app/--cross-cutting`,
      );
    }
    let entries: string[];
    if (names.length) {
      const pack = this.index.packOf(it) ?? PACK;
      const res = this.index.resolveFieldKeys(pack, "apps", names);
      if (res.dormant) {
        throw new ValidationError(
          `approve: ${id} — this item has no App link (the apps pack is absent), --app cannot resolve`,
        );
      }
      const nearest = () => {
        const apps = res.nodes.map((n) => {
          const m = n.meta as unknown as Record<string, unknown>;
          return {
            id: n.meta.id,
            repo: typeof m.repo === "string" ? m.repo : undefined,
            aliases: Array.isArray(m.aliases)
              ? m.aliases.filter((a): a is string => typeof a === "string")
              : undefined,
            domains: n.meta.domains,
          };
        });
        return rankApps(
          apps,
          {
            strong: `${it.meta.title}\n${it.meta.domains.join(" ")}`,
            lead: typeof it.meta.summary === "string" ? it.meta.summary : "",
            body: "",
          },
          { max: 1 },
        )[0];
      };
      const nearText = () => {
        const n = nearest();
        return n ? ` — nearest App: ${n}` : "";
      };
      const out: string[] = [];
      for (const [i, name] of names.entries()) {
        const r = res.results[i];
        if (r.candidate === undefined || r.matches.length === 0) {
          throw new ValidationError(
            `approve: no App '${name}'${nearText()} — check the id, or the App record's keys/aliases`,
          );
        }
        if (r.matches.length > 1) {
          throw new ValidationError(
            `approve: '${name}' matches ${r.matches.length} Apps ` +
              `(${r.matches.map((m) => m.id).join(", ")})${nearText()} — the name is ambiguous`,
          );
        }
        // the stored key's own case — 'DroneEngage_Mavlink' lands as the
        // App's spelling, and '<key>: **' resolves back through K-b
        out.push(`${r.matches[0].key}: **`);
      }
      entries = [...new Set(out)];
    } else {
      entries = [`cross-cutting — ${reason}`];
    }
    await this.store.setTouchesAtApproval(id, entries, this.actorFor("human"));
  }

  /**
   * Human approve. On an epic the same click also approves every draft
   * child — the plan carries no gate of its own, each part's draft status
   * is the only lock (one approve_plan event per child, the human actor).
   * A child that refuses is skipped, it never blocks the epic's approval.
   * `fix` is the human's approve-step Touches repair (TE-0765) — the API
   * layer admits it only without an agent session.
   */
  async approve(
    id: string,
    as?: string,
    mandate?: string,
    cost?: number,
    fix?: { app?: unknown; crossCutting?: unknown },
  ): Promise<PerformResult & { skipped_children?: { id: string; reason: string }[] }> {
    const it = this.item(id);
    const m = await this.mandateCheck(mandate, id, "approve");
    if (fix) await this.approveAppFix(id, fix);
    // TE-0767: union the resolved Apps' domains in before the status
    // moves — a refusal here leaves the item a draft, and humanPerform
    // re-reads the version setDomains may have bumped.
    await this.syncAppDomains(id);
    const r = await this.humanPerform(
      id,
      {
        type: "approve_plan",
        ...(as ? { as } : {}),
      },
      this.appLinkCtx(id),
    );
    await this.mandateUsed(m, id, "approve", cost);
    if (!isContainerType(it.meta.type)) return r;
    // TE-0555: the cascade skips a draft child that refuses — `as` may not
    // be one of its unit's approvers, and TE-0764 a child with no App —
    // and the reply names each skip with the refusal, so a partial
    // approval is never silent
    const skipped: { id: string; reason: string }[] = [];
    for (const cid of it.children) {
      const c = this.index.get(cid);
      if (!c || c.meta.status !== DRAFT_STATUS) continue;
      try {
        const cm = await this.mandateCheck(mandate, cid, "approve");
        await this.syncAppDomains(cid);
        await this.humanPerform(
          cid,
          {
            type: "approve_plan",
            ...(as ? { as } : {}),
          },
          this.appLinkCtx(cid),
        );
        await this.mandateNote(cm, cid, "approve");
      } catch (e) {
        skipped.push({ id: cid, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    return { ...r, skipped_children: skipped };
  }

  /** Next free D-id, counting ids already pushed to the plans upstream (DE-0299). */
  private async nextDecisionId(): Promise<string> {
    const remote = await remotePlanIds(this.wsr.ws.plansDir);
    return allocateId("D", [...this.index.decisions.keys(), ...remote]);
  }

  async answer(
    id: string,
    decisionTitle: string,
    mandate?: string,
    cost?: number,
    decidedBy?: string,
  ) {
    const m = await this.mandateCheck(mandate, id, "answer");
    const before = this.item(id);
    // the awaiting row needs no open question — its answer moves the item
    // back to work; everywhere else the refusal names the decision that
    // already closed the question so the human sees who beat them to it
    // (a steward seat answers while the claim is away)
    if (!before.meta.question && before.meta.status !== AWAIT_STATUS) {
      const last = this.latestDecision(before.meta.id);
      throw new InvalidTransitionError(
        last
          ? `no open question on ${before.meta.id} — ${last.meta.id} answered it (${last.meta.decided_by}) at ${this.decisionTime(last)}; use change_answer to revise`
          : `no open question on ${before.meta.id}`,
        before.meta.status,
        "answer",
      );
    }
    const meta = before.meta as unknown as Record<string, unknown>;
    const waitsOn = storedWaitsOn(meta);
    const waitOption = typeof meta.wait_option === "string" && meta.wait_option.trim() ? meta.wait_option.trim() : undefined;
    const keepWait = waitsOn.length > 0 && answerKeepsWait(decisionTitle, waitsOn, waitOption);
    const decisionId = await this.nextDecisionId();
    // TE-0786: the D-record binds the item's resolved Apps by default
    const apps = this.resolvedAppIds(before);
    const r = await this.humanPerform(
      id,
      {
        type: "answer",
        decisionId,
        decisionTitle,
        ...(apps.length ? { apps } : {}),
      },
      {},
      decidedBy,
    );
    // A non-wait answer clears the gate. A wait answer needs no write: the
    // field already rode through the answer transition as passthrough meta.
    if (waitsOn.length && !keepWait) {
      await this.store.annotate(id, {
        heading: "Log",
        lines: [`- ${this.clock.iso()} human answer did not keep the wait on ${waitsOn.join(", ")}`],
        metaPatch: { waits_on: undefined, wait_option: undefined },
      });
    }
    await this.mandateUsed(m, id, "answer", cost);
    return { ...r, ...(apps.length ? { apps } : {}) };
  }

  /** GL-0345: an option-button pick on a review's ask_human card — a decision
   *  record for the human, the item's status never moves. */
  async recordDecision(id: string, decisionTitle: string, question?: Question) {
    const decisionId = await this.nextDecisionId();
    // TE-0786: the D-record binds the item's resolved Apps by default
    const apps = this.resolvedAppIds(this.item(id));
    const r = await this.humanPerform(id, {
      type: "record_decision",
      decisionId,
      decisionTitle,
      question,
      ...(apps.length ? { apps } : {}),
    });
    return { ...r, ...(apps.length ? { apps } : {}) };
  }

  /** The item's newest decision by id, or undefined when it has none. */
  private latestDecision(
    id: string,
  ): { meta: DecisionMeta; sections: Section[]; path: string } | undefined {
    const own = [...this.index.decisions.values()]
      .filter((d) => {
        try {
          return parseItemRef(d.meta.item).id === id;
        } catch {
          return false;
        }
      })
      .sort((a, b) => a.meta.id.localeCompare(b.meta.id, undefined, { numeric: true }));
    return own[own.length - 1];
  }

  /** Best-effort `HH:MM` a decision file was last written (its `created` date as fallback). */
  private decisionTime(d: { meta: DecisionMeta; path: string }): string {
    try {
      const mt = statSync(d.path).mtime;
      const p = (n: number) => String(n).padStart(2, "0");
      return `${p(mt.getHours())}:${p(mt.getMinutes())}`;
    } catch {
      return d.meta.created ?? "unknown";
    }
  }

  /** Revise the answer already given: the item's latest decision. */
  async changeAnswer(id: string, decisionTitle: string) {
    const it = this.item(id);
    const last = this.latestDecision(id);
    if (!last) {
      throw new InvalidTransitionError(
        `cannot change_answer: ${id} has no answer yet`,
        it.meta.status,
        "change_answer",
      );
    }
    return this.humanPerform(id, {
      type: "change_answer",
      decisionId: last.meta.id,
      decisionTitle,
      previous: last.meta.title,
    });
  }

  /**
   * Orphan decisions (TE-0164): picks that record a choice nothing executed.
   * A decision is settled when any of these hold:
   *  - the human marked it `processed`;
   *  - a later item names the decision's item in relates/found_by/
   *    depends_on/parent — the follow-up exists;
   *  - the pick asked for inside work and the item's ## Log shows a later
   *    action (claim, submit, review, accept, …);
   *  - the decision's item reached a terminal status or is archived —
   *    nothing left to act on (TE-0777).
   * A pick asking for outside work ("create follow-up task", "separate bug
   * task", "propose …") settles only through the first two — an accept or a
   * resubmit on the item itself does not execute it.
   */
  orphanDecisions() {
    const EXTERNAL_PICK = /\b(follow-?up|separate task|new task|bug task|propose|spawn)\b/i;
    const ACTION =
      /\b(claimed|took over|submitted|bounced|handed off|released|answered|resumed|accepted|rejected|dropped|archived|completed|approved)\b/i;
    // item id → latest creation date of an item that references it — a pick
    // settles when a referencing item exists from the decision's day or later
    const referencing = new Map<string, string>();
    for (const it of this.index.items.values()) {
      const m = it.meta;
      const refs = [
        ...m.depends_on,
        ...m.relates,
        ...(m.found_by ?? []),
        ...(m.parent ? [m.parent] : []),
      ];
      for (const ref of refs) {
        try {
          const pid = parseItemRef(ref).id;
          const cur = referencing.get(pid);
          if (cur === undefined || (m.created ?? "") > cur) {
            referencing.set(pid, m.created ?? "");
          }
        } catch {
          /* unparseable ref */
        }
      }
    }
    const out: Array<{ id: string; item: string; title: string; created?: string; by?: string }> = [];
    for (const d of this.index.decisions.values()) {
      if (d.meta.processed) continue;
      let itemId = d.meta.item;
      try {
        itemId = parseItemRef(d.meta.item).id;
      } catch {
        /* keep the raw ref */
      }
      const refAt = referencing.get(itemId);
      if (refAt !== undefined && (!d.meta.created || refAt >= d.meta.created)) continue;
      const it = this.index.get(itemId);
      // TE-0777: a closed or archived item settles its decisions — the
      // inbox only holds what still needs the human
      if (it && (it.meta.archived || (this.index.packOf(it) ?? PACK).terminal.has(it.meta.status))) {
        continue;
      }
      if (it && !EXTERNAL_PICK.test(d.meta.title)) {
        const log = it.sections.find((s) => s.heading.toLowerCase() === "log");
        const lines = log?.body.split("\n") ?? [];
        const pickIdx = lines.findIndex((l) => l.includes(`→ ${d.meta.id}`));
        // no pick line and no mention at all = orphaned record; a mention
        // without a pick line (e.g. a promote approval) is a settled record
        if (pickIdx < 0) {
          if (lines.some((l) => l.includes(d.meta.id))) continue;
        } else if (lines.slice(pickIdx + 1).some((l) => ACTION.test(l))) {
          continue;
        }
      }
      out.push({
        id: d.meta.id,
        item: itemId,
        title: d.meta.title,
        created: d.meta.created,
        // a delegate's decision names its run — 'human' stays the default
        ...(d.meta.decided_by && d.meta.decided_by !== "human" ? { by: d.meta.decided_by } : {}),
      });
    }
    return out.sort((a, b) => compareIds(b.id, a.id));
  }

  /**
   * TE-0176: ids of the D-records a review-card option button wrote. A card
   * pick logged `picked "…" → D-NNNN` on the reviewed item; a promote
   * approval logs the same line but on the discussion it promotes, so only
   * non-discussion items count here.
   */
  reviewCardDecisionIds(): Set<string> {
    const ids = new Set<string>();
    for (const it of this.index.items.values()) {
      if (it.meta.type === DISCUSSION_TYPE) continue;
      const log = it.sections.find((s) => s.heading.toLowerCase() === "log");
      for (const l of log?.body.split("\n") ?? []) {
        const m = /picked ".*" → (D-\d+)/.exec(l);
        if (m) ids.add(m[1]);
      }
    }
    return ids;
  }

  /**
   * One-time listing for the human (TE-0176): the decision records review
   * cards wrote before the buttons did real actions. Read-only — nothing
   * is deleted here.
   */
  reviewCardDecisions() {
    const ids = this.reviewCardDecisionIds();
    return [...this.index.decisions.values()]
      .filter((d) => ids.has(d.meta.id))
      .map((d) => ({
        id: d.meta.id,
        item: d.meta.item,
        title: d.meta.title,
        created: d.meta.created,
        processed: Boolean(d.meta.processed),
      }))
      .sort((a, b) => compareIds(b.id, a.id));
  }

  /**
   * Mark a decision processed (TE-0164): its follow-through is done and it
   * leaves the inbox's decisions list. Human-only at the route; the flag
   * lives on the D-record so it survives item close.
   */
  async processDecision(decisionId: string) {
    const d = this.index.decisions.get(decisionId);
    if (!d) throw new NotFoundError(`no decision ${decisionId}`);
    if (d.meta.processed) return { ok: true };
    const ref = parseItemRef(d.meta.item);
    const itemId = ref.id;
    // TE-0831: the item can be gone — moved to another workspace or
    // removed (a ws:-qualified ref names another workspace's item). The
    // decision still settles: the processed flag lands on the D-file
    // directly and no item transition runs.
    const here =
      ref.workspace === undefined ||
      ref.workspace.toLowerCase() === this.wsr.ws.name.toLowerCase();
    if (!here || !this.index.getInsensitive(itemId)) {
      return this.processOrphanDecision(d);
    }
    return this.humanPerform(itemId, {
      type: "process_decision",
      decisionId: d.meta.id,
    });
  }

  /**
   * TE-0831: process a decision whose item is not in this workspace —
   * the same `processed:` flag the transition writes, minus the item
   * log line and event (there is no item to carry them).
   */
  private async processOrphanDecision(d: { meta: DecisionMeta; path: string }) {
    const now = this.clock.iso();
    const machine = this.wsr.store.machine;
    const did = d.meta.id;
    return this.store.enqueue(async () => {
      const doc = parseMarkdown(await readFile(d.path, "utf8"), DecisionMeta, d.path);
      doc.meta.processed = now;
      doc.meta.version += 1;
      const text = serializeMarkdown(doc);
      await writeFileAtomic(d.path, text);
      this.wsr.store.onFileWrite?.(d.path, text);
      this.index.decisions.set(did, {
        meta: doc.meta,
        sections: doc.sections,
        path: d.path,
      });
      const ev = await this.store.logEvent({
        ts: now,
        actor: "human",
        action: "process_decision",
        note: `decision ${did} processed — item ${String(doc.meta.item)} not in this workspace`,
        data: { decision: did },
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        [relative(this.wsr.ws.plansDir, d.path), join("events", machine, eventFileName(ev.ts))],
        `te: process decision ${did} by human`,
      );
      return { ok: true };
    });
  }

  async accept(
    id: string,
    by: "human" | "daemon" = "human",
    force = false,
    mandate?: string,
    cost?: number,
  ): Promise<{ meta: unknown; merged: unknown[]; bounced?: string[] }> {
    const it = this.item(id);
    const mandateRec = await this.mandateCheck(mandate, id, "accept");
    // refuse early — never merge work for an item that isn't in_review
    if (it.meta.status !== REVIEW_STATUS) {
      throw new InvalidTransitionError(
        `cannot accept from ${it.meta.status}`,
        it.meta.status,
        "accept",
      );
    }
    // TE-0194: review_unblocks lets dependents start, but nothing lands
    // before its dependencies are done — the human may force it.
    const open_deps = this.acceptBlockedDeps(it);
    if (by === "human" && !force && open_deps.length) {
      throw new InvalidTransitionError(
        `cannot accept — dependencies not done: ${open_deps.join(", ")} (${teCommand(`accept ${id} --force`, this.wsr.ws.config.name)} to accept anyway)`,
        it.meta.status,
        "accept",
      );
    }
    const claim = it.claim;
    // RS-0003: merge the claim branch(es) into base BEFORE marking done —
    // a conflict bounces the item back to in_progress while it's still
    // in_review (the state machine's merge_conflict action).
    let merged: Array<{ resource: string; repo: string; mergeCommit: string; branch: string }> = [];
    // RS-0003 / TE-0481: merge before done whether or not the claim file
    // survived. Overlay-mode claims often have no git targets, so scan the
    // item's Touches repos for te/<ID> branches too. Nothing lands silently:
    // required missing work, conflicts and dirty checkouts refuse or bounce.
    const mergeSpecs = await this.mergeRepoSpecs(it);
    const m = await mergeWork(this.wsr.ws, id, claim, this.home, {
      targets: it.meta.targets,
      repos: mergeSpecs,
    });
    const requiredMissing = m.missing.filter((x) => x.required);
    if (requiredMissing.length) {
      throw new InvalidTransitionError(
        `cannot accept — work not found or not mergeable: ${requiredMissing.map((x) => `${x.resource} (${x.reason})`).join(", ")}`,
        it.meta.status,
        "accept",
      );
    }
    if (m.conflicts.length || m.dirty.length) {
      const why = [
        ...m.conflicts.flatMap((c) => c.files.map((f) => `${c.resource}:${f}`)),
        ...m.dirty.map((d) => `${d} (dirty main checkout)`),
      ];
      if (!claim) {
        throw new InvalidTransitionError(
          `cannot accept — unmerged work cannot be merged: ${why.join(", ")}`,
          it.meta.status,
          "accept",
        );
      }
      const cur = this.item(id);
      await this.store.perform(
        id,
        cur.meta.version,
        { kind: "daemon", session: "daemon", machine: this.wsr.store.machine },
        { type: "merge_conflict", conflicts: why },
      );
      return { meta: cur.meta, merged: [], bounced: why };
    }
    merged = m.merged;
    if (m.scanned.length && !merged.length && !m.alreadyMerged.length) {
      const landed = await this.evidenceMergedInBase(it, m.scanned);
      if (!landed) {
        // TE-0806: a submission whose Evidence lists no commits has no work
        // to merge — name the human's way out (te done / reject) instead of
        // only the missing branch. With commits listed the message stays.
        const hint = evidenceCommits(it).length
          ? `te/${id} branch is missing or unmerged`
          : `this submission has no commits — if no code change was intended, run ${teCommand(`done ${id}`, this.wsr.ws.config.name)}; if a commit is missing, reject it`;
        throw new InvalidTransitionError(
          `cannot accept — no merged work found; ${hint}`,
          it.meta.status,
          "accept",
        );
      }
    }
    // TE-0368: only the human's accept scores the advice — an auto-accept
    // is the daemon's, not the human's call
    const r =
      by === "daemon"
        ? await this.daemonPerform(id, it.meta.version, { type: "accept" })
        : await this.humanPerform(id, { type: "accept" });
    for (const g of merged) {
      await this.store.annotate(id, {
        heading: "Evidence",
        lines: [`- merged ${g.branch} → ${g.mergeCommit.slice(0, 12)} (not pushed)`],
        metaPatch: {
          deliveries: [
            ...(((this.item(id).meta as Record<string, unknown>).deliveries as unknown[]) ?? []),
            {
              resource: g.resource,
              repo: g.repo,
              branch: g.branch,
              merge_commit: g.mergeCommit,
              at: this.clock.iso(),
            },
          ],
        },
      });
    }
    if (claim) await cleanupWork(this.wsr.ws, id, claim, { home: this.home });
    // snapshots are evidence for review only — expire them once accepted
    await cleanupSnapshots(this.wsr.ws, id, this.home).catch(() => {});
    if (by === "human") await this.mandateUsed(mandateRec, id, "accept", cost);
    return { ...r, merged };
  }

  async reject(id: string, reason?: string, release = false, mandate?: string, cost?: number) {
    const it = this.item(id);
    const m = await this.mandateCheck(mandate, id, "reject");
    const claim = it.claim;
    const r = await this.humanPerform(id, {
      type: "reject",
      reason,
      release,
    });
    await this.mandateUsed(m, id, "reject", cost);
    // release: the transition deleted the claim — tear the worktree down
    // too. Branches stay, so the next claim resumes the same work.
    if (claim && r.meta.status === READY_STATUS) {
      await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
    }
    return r;
  }

  async drop(id: string, reason?: string) {
    const it = this.item(id);
    const claim = it.claim;
    const r = await this.humanPerform(id, {
      type: "drop",
      reason,
    });
    if (claim) await cleanupWork(this.wsr.ws, id, claim, { home: this.home });
    return r;
  }

  /** Human: mark done from any status — no review, no merge; branches kept. */
  async complete(id: string, note?: string) {
    const it = this.item(id);
    const claim = it.claim;
    const r = await this.humanPerform(id, {
      type: "complete",
      note,
    });
    if (claim) await cleanupWork(this.wsr.ws, id, claim, { keepBranches: true, home: this.home });
    return r;
  }

  /** Human: park a draft/ready item — agents can't see or claim it. */
  async hold(id: string, reason?: string, mandate?: string, cost?: number) {
    const m = await this.mandateCheck(mandate, id, "hold");
    const r = await this.humanPerform(id, {
      type: HOLD_ACTION,
      reason,
    } as Action);
    await this.mandateUsed(m, id, "hold", cost);
    return r;
  }

  /** Human: release a hold → ready. */
  async unhold(id: string) {
    return this.humanPerform(id, { type: "unhold" });
  }

  /** Human: ready/hold/done → draft (needs approval again; reopens a done-by-mistake item). */
  async toDraft(id: string, reason?: string) {
    return this.humanPerform(id, {
      type: "to_draft",
      reason,
    });
  }

  /** Human: hide an item (status kept); refused while claimed. */
  async archive(id: string, reason?: string) {
    return this.humanPerform(id, {
      type: "archive",
      reason,
    });
  }

  async unarchive(id: string) {
    return this.humanPerform(id, { type: "unarchive" });
  }

  /** Human: bookmark an item (any status, even claimed — board ★, no workflow effect). */
  async star(id: string, color?: string) {
    const parsed = color === undefined ? undefined : StarColor.safeParse(color);
    if (parsed && !parsed.success) {
      throw new TeError("USAGE", `star color must be one of ${StarColor.options.join("|")}`);
    }
    return this.humanPerform(id, {
      type: "star",
      color: parsed?.data,
    });
  }

  async unstar(id: string) {
    return this.humanPerform(id, { type: "unstar" });
  }

  /** Human: remove an item from tracking (task file stays, untagged). */
  async deleteItem(id: string, reason?: string) {
    this.item(id);
    return this.store.deleteItem(id, this.actorFor("human"), reason);
  }

  /** Agent or human: write the plain-English version (no claim needed — it touches no code). */
  async simple(id: string, actor: Session | "human", text: string) {
    this.item(id);
    return this.store.setSimple(id, text, this.actorFor(actor));
  }

  /** Add a multi-line note to the item (task file `## Notes`). */
  async note(id: string, actor: Session | "human", text: string) {
    this.item(id);
    return this.store.addNote(id, text, this.actorFor(actor));
  }

  /**
   * Record one option the agent weighed on the item (TE-0403) — a
   * rejected option keeps its reason so the next agent and the reviewers
   * see why it was dropped. Lands as a record in the managed
   * `## Thoughts` section (task file in overlay mode, item file in
   * standard). A claim is not necessary; option and reason take 40 words
   * at most each — over is refused.
   */
  async think(
    id: string,
    actor: Session | "human",
    t: { option: string; verdict: string; reason: string },
  ) {
    const option = (t.option ?? "").trim();
    const reason = (t.reason ?? "").trim();
    const verdict = (t.verdict ?? "").trim().toLowerCase();
    if (!option || !reason) throw new ValidationError("think needs {option, verdict, reason}");
    if (verdict !== "rejected" && verdict !== "chosen") {
      throw new ValidationError("think verdict must be rejected|chosen");
    }
    const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
    if (words(option) > 40) throw new ValidationError("think: the option is over 40 words");
    if (words(reason) > 40) throw new ValidationError("think: the reason is over 40 words");
    this.item(id);
    return this.store.addThought(
      id,
      { option, verdict: verdict as "rejected" | "chosen", reason },
      this.actorFor(actor),
    );
  }

  /**
   * Correct a wrong record without rewriting it (TE-0388 / K4): appends a
   * `supersedes` record naming the old text, the correct value and the
   * reason — the old record stays stored and loads marked superseded.
   * `stream` names the record stream (default `evidence`): a section
   * stream takes the item id, `decision` the D-NNNN, `lesson` the
   * #domain. A stream the pack marks `correctable: false` refuses — its
   * records are append-only facts. Any session may correct the record
   * (the reviewer who spots it is rarely the holder).
   */
  async supersede(
    id: string,
    actor: Session | "human",
    s: { stream?: string; line: string; correct: string; reason?: string },
  ) {
    const line = s.line.trim();
    const correct = s.correct.trim();
    if (!line || !correct) throw new ValidationError("supersede needs {line, correct[, reason]}");
    const who = actor === "human" ? "human" : actor.id;
    const now = this.clock.iso();
    const body = correctionBody(line, correct, s.reason, who, now);
    const streamId = (s.stream?.trim() || "evidence").toLowerCase();
    const spec = streamSpec(streamId, this.recordPackOf(id));
    if (!spec) throw new ValidationError(`unknown record stream '${streamId}'`);
    if (spec.correctable === false)
      throw new ValidationError(`stream '${streamId}' takes no corrections — it is append-only`);
    if (spec.storage?.kind === "file") {
      if (streamId === "lesson") return this.supersedeLesson(id, actor, body, who, now);
      if (streamId === "decision") return this.supersedeDecision(id, actor, body, who, now);
      throw new ValidationError(`stream '${streamId}' takes no corrections`);
    }
    this.item(id);
    const heading = spec.storage?.kind === "section" ? spec.storage.section! : streamId;
    return this.store.annotate(id, {
      heading,
      lines: [`- ${body}`],
      log: [`- ${now} ${who} superseded ${/^[aeiou]/i.test(heading) ? "an" : "a"} ${heading} line`],
      actor: this.actorFor(actor),
    });
  }

  /**
   * The lesson side of supersede (TE-0388 / K4): `id` is the #domain —
   * the correction lands as a `- <date> <session> — supersedes …` record
   * in lessons/<domain>.md.
   */
  private async supersedeLesson(
    domain: string,
    actor: Session | "human",
    body: string,
    who: string,
    now: string,
  ) {
    const dom = normalizeDomain(domain);
    if (!dom)
      throw new ValidationError("supersede on stream 'lesson' needs the #domain as id");
    const machine = this.wsr.store.machine;
    return this.store.enqueue(async () => {
      const file = await appendLessonCorrection(this.wsr.ws.plansDir, dom, body, {
        at: now,
        actor: { session: who, machine },
        basis: { kind: "record", ref: `lesson:${dom}` },
      });
      const ev = await this.store.logEvent({
        ts: now,
        actor: who,
        session: actor === "human" ? undefined : actor.id,
        action: "supersede",
        note: `lesson #${dom}`,
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        [relative(this.wsr.ws.plansDir, file), join("events", machine, eventFileName(ev.ts))],
        `te: supersede lesson #${dom} by ${who}`,
      );
      return { domain: dom };
    });
  }

  /**
   * The decision side of supersede (TE-0388 / K4): `id` is the D-NNNN —
   * the correction lands as a `- supersedes …` record under a
   * `## Corrections` section at the end of the decision file.
   */
  private async supersedeDecision(
    id: string,
    actor: Session | "human",
    body: string,
    who: string,
    now: string,
  ) {
    const did = id.trim().toUpperCase();
    if (!this.index.decisions.has(did)) throw new NotFoundError(`no decision ${did}`);
    const machine = this.wsr.store.machine;
    const rel = join("decisions", `${did}.md`);
    return this.store.enqueue(async () => {
      const abs = join(this.wsr.ws.plansDir, rel);
      const next = appendCorrectionToDoc(
        await readFile(abs, "utf8"),
        `- ${body}${recordTrailer({
          at: now,
          actor: { session: who, machine },
          basis: { kind: "record", ref: `decision:${did}` },
        })}`,
      );
      await writeFileAtomic(abs, next);
      const parsed = parseMarkdown(next, DecisionMeta, abs);
      this.index.decisions.set(did, {
        meta: parsed.meta,
        sections: parsed.sections,
        path: abs,
      });
      const ev = await this.store.logEvent({
        ts: now,
        actor: who,
        session: actor === "human" ? undefined : actor.id,
        item: typeof parsed.meta.item === "string" ? parsed.meta.item : undefined,
        action: "supersede",
        note: `decision ${did}`,
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        [rel, join("events", machine, eventFileName(ev.ts))],
        `te: supersede decision ${did} by ${who}`,
      );
      return { decision: did };
    });
  }

  /**
   * Mark two decisions as opposing (TE-0406): each one's stored
   * `conflicts_with` names the other — the daemon makes no language
   * judgement, the record data declares the pair. `te validate` flags the
   * pair until a supersede of either side clears it. Any session may
   * mark, no claim — like supersede, the spotter is rarely the holder.
   */
  async conflictDecisions(aId: string, bId: string, actor: Session | "human") {
    const a = aId.trim().toUpperCase();
    const b = bId.trim().toUpperCase();
    if (a === b) throw new ValidationError("conflict needs two different decision ids");
    for (const did of [a, b]) {
      if (!this.index.decisions.has(did)) throw new NotFoundError(`no decision ${did}`);
    }
    const who = actor === "human" ? "human" : actor.id;
    const machine = this.wsr.store.machine;
    const now = this.clock.iso();
    return this.store.enqueue(async () => {
      const touched: string[] = [];
      for (const [did, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const rel = join("decisions", `${did}.md`);
        const abs = join(this.wsr.ws.plansDir, rel);
        const doc = parseMarkdown(await readFile(abs, "utf8"), DecisionMeta, abs);
        const cur = (doc.meta.conflicts_with ?? []).map((x) => x.toUpperCase());
        if (cur.includes(other)) continue;
        doc.meta.conflicts_with = [...cur, other];
        await writeFileAtomic(abs, serializeMarkdown(doc));
        this.index.decisions.set(did, {
          meta: doc.meta,
          sections: doc.sections,
          path: abs,
        });
        touched.push(rel);
      }
      const ev = await this.store.logEvent({
        ts: now,
        actor: who,
        session: actor === "human" ? undefined : actor.id,
        action: "conflict",
        note: `decisions ${a} + ${b}`,
      });
      this.store.onEvent?.(ev);
      await this.store.commitPlanFiles(
        [...touched, join("events", machine, eventFileName(ev.ts))],
        `te: conflict ${a} + ${b} by ${who}`,
      );
      return { decisions: [a, b] };
    });
  }

  /**
   * Attach a file to an item's `## Artifacts` — any session may attach to
   * any item, no claim needed (like ask): planners attach mockups to drafts.
   * `sensitive` marks the line `!sensitive` and returns a warning — the file
   * goes into the plans git repo.
   */
  async attach(
    id: string,
    actor: Session | "human",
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
  ) {
    this.item(id);
    const r = await this.store.attachArtifact(id, a, this.actorFor(actor));
    return {
      ...r,
      ...(a.sensitive
        ? {
            warning:
              ".artifacts/ is part of the plans git repo — a !sensitive file stays visible there",
          }
        : {}),
    };
  }

  /** Remove one `## Artifacts` line — the file on disk stays. Any session, no claim. */
  async detach(id: string, actor: Session | "human", path: string) {
    this.item(id);
    return this.store.detachArtifact(id, path, this.actorFor(actor));
  }

  /**
   * Save a chat as a discussion (TE-0157): create the DISC item with its
   * distilled sections, write the transcript as
   * `<project>/DISC-NN-<slug>.transcript.md` and link it in ## Artifacts.
   * Claude Code JSONL converts to Markdown turns first. The secret scan
   * refuses hits unless `redact` ([REDACTED] each) or `sensitive` (kept,
   * `!sensitive` tag) is set. The reply always warns that the transcript
   * goes into the plans git repo.
   */
  async capture(
    actor: Session | "human",
    a: {
      title: string;
      project?: string;
      summary?: string;
      sections?: Record<string, string>;
      participants?: string[];
      relates?: string[];
      transcript_text?: string;
      transcript_path?: string;
      domains?: string[];
      /** TE-0768: the Apps the saved chat is about — App names or keys */
      apps?: string[];
      /** TE-0527: folder id the new discussion is filed in, in the create write itself */
      folder?: string;
      redact?: boolean;
      sensitive?: boolean;
      /** also keep the untouched raw export gzipped on this machine only (TE-0181) */
      keep_raw?: boolean;
    },
  ) {
    if (!a.title?.trim()) throw new ValidationError("capture needs {title}");
    if (a.transcript_text === undefined && a.transcript_path === undefined) {
      throw new ValidationError("capture needs transcript_text or transcript_path");
    }
    let raw = a.transcript_text ?? "";
    if (a.transcript_path !== undefined) {
      const given = a.transcript_path.replace(/\\/g, "/");
      const abs = given.startsWith("/") ? resolve(given) : resolve(this.wsr.ws.root, given);
      const st = existsSync(abs) ? statSync(abs) : undefined;
      if (!st?.isFile()) throw new NotFoundError(`capture: transcript not found: ${a.transcript_path}`);
      raw = readFileSync(abs, "utf8");
    }
    // Claude Code JSONL → Markdown turns; plain text / Markdown pass through
    const conv = transcriptToMarkdown(raw);
    let text = conv.text;
    const maxMb = this.wsr.ws.config.discussions.transcript_max_mb;
    const mb = Buffer.byteLength(text, "utf8") / 1048576;
    if (mb > maxMb) {
      throw new ValidationError(
        `transcript is ${mb.toFixed(1)} MB — over discussions.transcript_max_mb (${maxMb} MB)`,
      );
    }
    // secret scan — the transcript lands in the plans git repo
    let hits = scanSecrets(text);
    let redacted = false;
    if (hits.length && a.redact) {
      const r = redactSecrets(text);
      text = r.text;
      hits = r.hits;
      redacted = true;
    } else if (hits.length && !a.sensitive) {
      throw new ValidationError(
        `transcript holds ${hits.length} secret-looking string(s): ` +
          hits.map((h) => `line ${h.line} (${h.kind} ${h.preview})`).join("; ") +
          ` — pass redact: true to mask them or sensitive: true to keep them`,
      );
    }
    const sections: Record<string, string> = { ...(a.sections ?? {}) };
    if (a.participants?.length && !sections["Participants"]) {
      sections["Participants"] = a.participants.map((p) => `- ${p}`).join("\n");
    }
    // TE-0786: no apps given → the discussion binds the union of the
    // resolved Apps of the items it relates to; an explicit list, even
    // an empty one, wins.
    let apps = a.apps;
    let boundApps: string[] | undefined;
    if (apps === undefined && a.relates?.length) {
      const appIds = new Set<string>();
      for (const ref of a.relates) {
        let parsed;
        try {
          parsed = parseItemRef(ref);
        } catch {
          continue;
        }
        if (parsed.workspace) continue;
        for (const app of this.resolvedAppIds(this.index.get(parsed.id))) appIds.add(app);
      }
      if (appIds.size) {
        apps = [...appIds].sort(compareIds);
        boundApps = apps;
      }
    }
    const { ids, files } = await this.propose(
      [
        {
          type: DISCUSSION_TYPE,
          title: a.title.trim(),
          project: a.project,
          summary: a.summary,
          sections,
          relates: a.relates,
          domains: a.domains,
          apps,
          folder: a.folder,
        },
      ],
      actor,
    );
    const id = ids[0];
    // a saved chat is a record, not a proposal — it lands ready under the
    // capturer's own name (TE-0180), the human drops it if unwanted
    const created = this.item(id);
    await this.store.perform(id, created.meta.version, this.actorFor(actor), {
      type: "source_ready",
    });
    const { path } = await this.store.captureTranscript(
      id,
      {
        content: text.endsWith("\n") ? text : `${text}\n`,
        caption: "raw transcript of the saved chat",
        sensitive: a.sensitive,
      },
      this.actorFor(actor),
    );
    // TE-0181: the stored transcript drops tool output; keep_raw leaves
    // the untouched export gzipped under the home dir — never in plans git
    let raw_store: string | undefined;
    if (a.keep_raw) {
      const dir = join(
        this.home ?? homedir(),
        ".teamengage",
        "transcripts",
        this.wsr.ws.config.name,
      );
      mkdirSync(dir, { recursive: true });
      raw_store = join(dir, `${id}.jsonl.gz`);
      writeFileSync(raw_store, gzipSync(raw));
    }
    return {
      id,
      file: files[0],
      transcript: path,
      format: conv.format,
      ...(boundApps?.length ? { apps: boundApps } : {}),
      ...(raw_store ? { raw_store } : {}),
      ...(redacted ? { redacted: hits.length } : {}),
      ...(hits.length ? { secret_hits: hits.map((h) => `line ${h.line} (${h.kind})`) } : {}),
      warning:
        "the transcript goes into the plans git repo — every machine that pulls it can read it" +
        (a.sensitive ? " (tagged !sensitive)" : ""),
    };
  }

  /**
   * The workspace pack's conversation type (TE-0697) — the files type whose
   * field set declares `participants`, plus the pack that owns it.
   */
  private conversationTypeOf(): { pack: Pack; type: Pack["types"][number] } | undefined {
    for (const pack of this.index.loadedPacks()) {
      const type = pack.types.find(
        (t) => t.files !== undefined && (t.fields ?? []).includes("participants"),
      );
      if (type) return { pack, type };
    }
    return undefined;
  }

  /** The workspace's conversation nodes, newest first — the focus screen's strip. */
  listConversations() {
    const found = this.conversationTypeOf();
    if (found === undefined) return [];
    return [...this.index.items.values()]
      .filter((i) => i.meta.type === found.type.id)
      .sort((a, b) => compareIds(b.meta.id, a.meta.id))
      .map((i) => ({
        id: i.meta.id,
        title: i.meta.title,
        kind: i.meta.kind,
        state: i.meta.state,
        participants: i.meta.participants ?? [],
        reply_by: i.meta.reply_by,
        source: i.meta.source,
        updated: i.meta.updated,
        file: i.path,
      }));
  }

  /**
   * TE-0697: capture a conversation — pasted text or a file (.eml, .mbox,
   * a chat export) becomes conversation document node(s), each with a
   * `.transcript.md` sidecar beside the doc that keeps the raw words and an
   * `## Artifacts` line that declares it. From/To/Cc addresses resolve
   * against the pack's person keys; an address no card knows makes one
   * draft person in the inbox — a second capture of the same sender makes
   * no second card. The transcript's size cap and secret scan run exactly
   * like a discussion capture's.
   */
  async captureConversation(
    actor: Session | "human",
    a: {
      text?: string;
      path?: string;
      /** the file's name when the caller read it client-side — picks the format */
      filename?: string;
      title?: string;
      kind?: string;
      state?: string;
      reply_by?: string;
      /** extra participant names/addresses merged into every conversation */
      participants?: string[];
      redact?: boolean;
      sensitive?: boolean;
    },
  ): Promise<{
    conversations: { id: string; title: string; file: string; participants: string[] }[];
    persons: { id: string; name: string }[];
    redacted?: number;
  }> {
    if (a.text === undefined && a.path === undefined) {
      throw new ValidationError("conversation capture needs text or path");
    }
    let raw = a.text ?? "";
    if (a.path !== undefined) {
      const given = a.path.replace(/\\/g, "/");
      const abs = given.startsWith("/") ? resolve(given) : resolve(this.wsr.ws.root, given);
      const st = existsSync(abs) ? statSync(abs) : undefined;
      if (!st?.isFile()) {
        throw new NotFoundError(`conversation capture: file not found: ${a.path}`);
      }
      raw = readFileSync(abs, "utf8");
      a.filename ??= basename(abs);
    }
    if (!raw.trim()) throw new ValidationError("conversation capture: the input is empty");

    const found = this.conversationTypeOf();
    if (found === undefined) {
      throw new ValidationError("the workspace pack declares no conversation type");
    }
    const { pack, type } = found;
    // the participants relation's `to` names the person type the strings
    // resolve against — without it the strings stay raw and no drafts land
    const rel = (pack.relations ?? []).find((r) => r.field === "participants");
    const personType = rel?.to?.length ? typeSpec(pack, parseToType(rel.to[0]).type) : undefined;
    const stateValues = pack.node_fields?.["state"]?.values;
    if (a.state !== undefined && stateValues !== undefined && !stateValues.includes(a.state)) {
      throw new ValidationError(
        `conversation state must be one of ${stateValues.join(", ")} — got '${a.state}'`,
      );
    }
    const KINDS = new Set(["email", "chat", "meeting", "call"]);
    if (a.kind !== undefined && !KINDS.has(a.kind)) {
      throw new ValidationError(`conversation kind must be one of ${[...KINDS].join(", ")}`);
    }

    // ---- split the input into one candidate per conversation ----------
    const fname = a.filename ? basename(a.filename).toLowerCase() : "";
    const ext = /\.([a-z0-9]+)$/.exec(fname)?.[1];
    const addrString = (x: MailAddress) =>
      x.address ? (x.name ? `${x.name} <${x.address}>` : x.address) : x.name;
    const ofThreads = (threads: MailMessage[][]) =>
      threads.map((t) => ({
        transcript: mailTranscript(t),
        title: conversationTitle(t, a.title ?? "conversation"),
        participants: [
          ...new Set(t.flatMap((m) => mailParticipants(m).map(addrString)).filter(Boolean)),
        ],
      }));
    let convs: { transcript: string; title: string; participants: string[] }[];
    let kind = a.kind;
    let provenance: string;
    if (ext === "mbox") {
      const threads = mboxThreads(raw);
      if (!threads.length) throw new ValidationError("the mbox holds no messages");
      convs = ofThreads(threads);
      kind ??= "email";
      provenance = `mbox:${fname}`;
    } else if (ext === "eml" || (!ext && looksLikeEml(raw))) {
      convs = ofThreads([[parseEml(raw)]]);
      kind ??= "email";
      provenance = fname ? `eml:${fname}` : "paste";
    } else {
      // a chat export — JSONL folds to ## turns; speaker names at line
      // starts seed the participants the person keys resolve
      const conv = transcriptToMarkdown(raw);
      const SPEAKER = /^(?:\*\*)?([A-Za-z][\w.-]{1,30})(?:\*\*)?:[ \t]/gm;
      const speakers = [
        ...new Set([...raw.matchAll(SPEAKER)].map((m) => m[1])),
      ].filter(
        (n) =>
          !/^(from|to|cc|bcc|subject|date|sent|re|assistant|agent|ai|claude|devin|gemini|codex|gpt|copilot|system|human|user)$/i.test(
            n,
          ),
      );
      convs = [
        {
          transcript: conv.text,
          title:
            a.title ??
            raw
              .split("\n")
              .map((l) => l.trim())
              .find((l) => l !== "")
              ?.slice(0, 80) ??
            "conversation",
          participants: speakers,
        },
      ];
      kind ??= "chat";
      provenance = fname ? `chat:${fname}` : "paste";
    }
    if (a.title !== undefined && convs.length === 1) convs[0].title = a.title;

    // ---- size cap + secret scan on every transcript -------------------
    const maxMb = this.wsr.ws.config.discussions.transcript_max_mb;
    let redacted = 0;
    let keptHits = 0;
    for (const c of convs) {
      const mb = Buffer.byteLength(c.transcript, "utf8") / 1048576;
      if (mb > maxMb) {
        throw new ValidationError(
          `a transcript is ${mb.toFixed(1)} MB — over discussions.transcript_max_mb (${maxMb} MB)`,
        );
      }
      let hits = scanSecrets(c.transcript);
      if (hits.length && a.redact) {
        const r = redactSecrets(c.transcript);
        c.transcript = r.text;
        hits = r.hits;
        redacted += hits.length;
      }
      if (hits.length && !a.sensitive) {
        throw new ValidationError(
          `a transcript holds ${hits.length} secret-looking string(s): ` +
            hits.map((h) => `line ${h.line} (${h.kind} ${h.preview})`).join("; ") +
            ` — pass redact: true to mask them or sensitive: true to keep them`,
        );
      }
      keptHits += hits.length;
    }

    // ---- participant resolution + draft persons -----------------------
    // the spellings one participant string can match on — "Name <a@b>"
    // tries the address, then the bare name, then the whole string
    const candidatesOf = (s: string): string[] => {
      const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(s.trim());
      const raw = m ? [m[2], m[1].trim(), s.trim()] : [s.trim()];
      return [...new Set(raw.map((x) => x.toLowerCase()).filter(Boolean))];
    };
    const persons =
      personType === undefined
        ? []
        : [...this.index.items.values()].filter((i) => i.meta.type === personType.id);
    const personKeys = new Map<IndexedItem, Set<string>>(
      persons.map((i) => [
        i,
        new Set(keyValues(pack, i.meta).map((k) => k.toLowerCase())),
      ]),
    );
    const resolvePerson = (s: string): IndexedItem | undefined => {
      const cs = candidatesOf(s);
      for (const [i, keys] of personKeys) {
        if (cs.some((c) => keys.has(c))) return i;
      }
      return undefined;
    };
    const personDraft = (
      s: string,
    ): { name: string; keys: string[] } => {
      const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(s.trim());
      if (m) return { name: m[1].trim() || m[2].split("@")[0], keys: [m[2].toLowerCase()] };
      if (/^\S+@\S+$/.test(s.trim())) {
        return { name: s.trim().split("@")[0], keys: [s.trim().toLowerCase()] };
      }
      return { name: s.trim(), keys: [s.trim().toLowerCase()] };
    };

    const plansDir = this.wsr.ws.plansDir;
    const root = taskFolderOf(plansDir);
    const dir = documentGlobDir(root, type.files as string);
    const suffix = basename(type.files as string).replace(/^[*?]+/, "");
    const convPrefix = type.id.replace(/[^a-z0-9]/gi, "").slice(0, 3).toUpperCase() || "CON";
    const personDir = personType?.files ? documentGlobDir(root, personType.files) : undefined;
    const personSuffix = personType?.files
      ? basename(personType.files).replace(/^[*?]+/, "")
      : "";
    const personPrefix = personType
      ? personType.id.replace(/[^a-z0-9]/gi, "").slice(0, 3).toUpperCase() || "PER"
      : "PER";
    const takenIds = (d: string): string[] => {
      const taken = [...this.index.items.keys()];
      for (const f of existsSync(d) ? readdirSync(d) : []) {
        const m = /^([A-Z]+-\d+)/i.exec(f);
        if (m) taken.push(m[1]);
      }
      return taken;
    };

    return await this.store.enqueue(async () => {
      const now = this.store.clock.iso();
      mkdirSync(dir, { recursive: true });
      const newPersons: { id: string; name: string }[] = [];
      const drafts = new Map<string, { id: string; name: string }>();
      const makeDraftPerson = async (s: string): Promise<{ id: string; name: string }> => {
        const key = candidatesOf(s)[0] ?? s.trim().toLowerCase();
        const have = drafts.get(key);
        if (have) return have;
        const { name, keys } = personDraft(s);
        const pid = allocateId(personPrefix, takenIds(personDir as string));
        const meta = {
          id: pid,
          type: (personType as NonNullable<typeof personType>).id,
          title: name,
          name,
          // the inbox is the status on the kernel's first phase — a pack
          // without it on the person type lands the card at its initial
          status: (personType as NonNullable<typeof personType>).statuses?.includes(
            phaseStatus(pack, KERNEL_PHASES[0]),
          )
            ? phaseStatus(pack, KERNEL_PHASES[0])
            : initialStatusOf(pack, (personType as NonNullable<typeof personType>).id),
          keys,
          version: 1,
          created: now,
          updated: now,
        };
        mkdirSync(personDir as string, { recursive: true });
        const abs = join(personDir as string, `${pid}${personSuffix}`);
        writeFileSync(
          abs,
          `${emitFrontmatter(meta)}# ${name}\n\nCaptured from a conversation — confirm or drop.\n`,
        );
        try {
          execFileSync("git", ["-C", plansDir, "add", "--", relative(plansDir, abs)], {
            windowsHide: true,
          });
        } catch {
          /* staging is best-effort — the next task-folder commit sweeps it */
        }
        await this.index.upsertFile(abs);
        const fresh = this.index.items.get(pid);
        if (fresh) personKeys.set(fresh, new Set(keys.map((k) => k.toLowerCase()).concat(name.toLowerCase())));
        await this.store.logEvent({
          ts: now,
          actor: actor === "human" ? "human" : actor.id,
          action: "conversation_capture_person",
          item: pid,
          note: `captured '${name}' → ${pid} (draft)`,
        });
        const made = { id: pid, name };
        drafts.set(key, made);
        newPersons.push(made);
        return made;
      };

      const results: { id: string; title: string; file: string; participants: string[] }[] = [];
      for (const c of convs) {
        const stored: string[] = [];
        for (const p of [...c.participants, ...(a.participants ?? [])]) {
          if (!p.trim()) continue;
          const found = resolvePerson(p);
          const name = found
            ? String(found.meta.name ?? found.meta.id)
            : personType?.files !== undefined && personDir !== undefined
              ? (await makeDraftPerson(p)).name
              : p.trim();
          if (!stored.includes(name)) stored.push(name);
        }
        const slug = allocateId(convPrefix, takenIds(dir));
        const abs = join(dir, `${slug}${suffix}`);
        const meta = {
          id: slug,
          type: type.id,
          title: c.title,
          status: initialStatusOf(pack, type.id),
          version: 1,
          created: now,
          updated: now,
          kind,
          participants: stored,
          source: provenance,
          ...(a.reply_by !== undefined ? { reply_by: a.reply_by } : {}),
          state: a.state ?? "needs_reply",
        };
        const relPath = relative(plansDir, abs).split(sep).join("/");
        const transcriptPath = relPath.replace(/\.md$/i, ".transcript.md");
        const summary = c.transcript.replace(/^##[^\n]*\n/gm, "").replace(/\n{2,}/g, " ").trim().slice(0, 400);
        const file =
          `${emitFrontmatter(meta)}# ${meta.title}\n\n` +
          // the item page's simple tab reads ## Simple; the digest task's
          // summary slot is ## Summary — both keep the short line
          `## Simple\n\n${summary}\n\n## Summary\n\n${summary}\n\n` +
          `## Artifacts\n\n- ${transcriptPath} — raw transcript of the captured conversation${a.sensitive ? " !sensitive" : ""}\n`;
        writeFileSync(abs, file);
        writeFileSync(join(plansDir, transcriptPath), c.transcript.endsWith("\n") ? c.transcript : `${c.transcript}\n`);
        try {
          execFileSync(
            "git",
            ["-C", plansDir, "add", "--", relPath, transcriptPath],
            { windowsHide: true },
          );
        } catch {
          /* staging is best-effort — the next task-folder commit sweeps it */
        }
        await this.index.upsertFile(abs);
        await this.store.logEvent({
          ts: now,
          actor: actor === "human" ? "human" : actor.id,
          action: "conversation_capture",
          item: slug,
          note: `captured '${meta.title}' → ${slug} (${kind})`,
        });
        results.push({ id: slug, title: meta.title, file: relPath, participants: stored });
      }
      return { conversations: results, persons: newPersons };
    }).then((r) => ({
      ...r,
      ...(redacted ? { redacted } : {}),
      ...(keptHits ? { secret_hits: keptHits } : {}),
    }));
  }

  /**
   * TE-0698: the input one `focus_digest` call hands the slicing agent —
   * the conversation's participants and raw transcript plus the
   * workspace's digest-model setting. `digest_model: claude` in
   * workspace.yaml switches the slicing to Claude (`claude -p`, command
   * overridable with `digest_command`); anything else — and the absent
   * default — is the local teaboy model behind `digest_endpoint` (default
   * http://localhost:8080/v1/chat/completions). `digested` reports the
   * ## Digest witness, so a second run can stop before it calls a model.
   */
  focusDigestInput(id: string): {
    id: string;
    title: string;
    participants: string[];
    transcript: string;
    model: { kind: "teaboy"; endpoint: string } | { kind: "claude"; command: string };
    digested: boolean;
  } {
    const it = this.item(id);
    const found = this.conversationTypeOf();
    if (found === undefined || it.meta.type !== found.type.id) {
      throw new ValidationError(`focus_digest: ${id} is a ${it.meta.type}, not a conversation`);
    }
    const file = this.transcriptFileOf(it);
    const transcript = file !== undefined && existsSync(file) ? readFileSync(file, "utf8") : "";
    const cfg = this.wsr.ws.config as unknown as Record<string, unknown>;
    const str = (k: string) => {
      const v = cfg[k];
      return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
    };
    const model =
      str("digest_model")?.toLowerCase() === "claude"
        ? { kind: "claude" as const, command: str("digest_command") ?? "claude -p" }
        : {
            kind: "teaboy" as const,
            endpoint: str("digest_endpoint") ?? "http://localhost:8080/v1/chat/completions",
          };
    return {
      id: it.meta.id,
      title: it.meta.title,
      participants: (it.meta.participants as string[] | undefined) ?? [],
      transcript,
      model,
      digested: this.conversationDigested(it, found.pack),
    };
  }

  /**
   * TE-0698: whether the conversation already carries the digest's `## Digest`
   * witness line — the stream name the pack declares, or the stream id
   * itself when no pack declares it.
   */
  private conversationDigested(it: IndexedItem, pack?: Pack): boolean {
    const spec = streamSpec("conv_digest", pack ?? this.index.packOf(it));
    const heading =
      spec?.storage?.kind === "section" ? spec.storage.section! : "conv_digest";
    const abs = join(this.wsr.ws.plansDir, it.path);
    if (!existsSync(abs)) return false;
    const body = sectionBody(readFileSync(abs, "utf8"), heading) ?? "";
    return /\bdigested\b/i.test(body);
  }

  /**
   * TE-0698: one `focus_digest` call writes the slicing agent's result on a
   * conversation — the `## Summary` body, one dated `## Timeline` record
   * line on each participant person (a record stream, not a body edit),
   * one draft item per ask in the inbox (`for: me` + `about_person` for
   * "I owe", `for: <person>` for "they owe", `source` linking back to the
   * conversation), and `state` when the model says who answers next.
   * A conversation whose `## Digest` witness exists already is skipped —
   * the same digest run twice adds nothing.
   */
  async focusDigest(
    actor: Session | "human",
    id: string,
    a: {
      summary?: string;
      state?: string;
      persons?: { person?: string; line?: string }[];
      asks?: { title?: string; direction?: string; person?: string; due?: string }[];
    },
  ): Promise<{
    id: string;
    skipped: boolean;
    timeline?: { id: string; person: string }[];
    asks?: { id: string; title: string; for?: string; about_person?: string }[];
  }> {
    const it = this.item(id);
    const found = this.conversationTypeOf();
    if (found === undefined || it.meta.type !== found.type.id) {
      throw new ValidationError(`focus_digest: ${id} is a ${it.meta.type}, not a conversation`);
    }
    const { pack } = found;
    const summary = a.summary?.trim() ?? "";
    if (!summary) throw new ValidationError("focus_digest needs {summary}");
    const stateValues = pack.node_fields?.["state"]?.values;
    if (a.state !== undefined) {
      const v = a.state.trim();
      if (stateValues !== undefined && !stateValues.includes(v)) {
        throw new ValidationError(
          `focus_digest state must be one of ${stateValues.join(", ")} — got '${a.state}'`,
        );
      }
      a.state = v;
    }
    const persons = (a.persons ?? []).map((p, i) => {
      const person = p.person?.trim() ?? "";
      const line = p.line?.trim() ?? "";
      if (!person || !line) {
        throw new ValidationError(`focus_digest persons[${i}] needs {person, line}`);
      }
      return { person, line };
    });
    const asks = (a.asks ?? []).map((k, i) => {
      const title = (k.title ?? "").replace(/\s+/g, " ").trim();
      const person = (k.person ?? "").trim();
      const direction = (k.direction ?? "").trim().toLowerCase();
      if (!title || !person) {
        throw new ValidationError(`focus_digest asks[${i}] needs {title, person}`);
      }
      if (direction !== "i_owe" && direction !== "they_owe") {
        throw new ValidationError(
          `focus_digest asks[${i}].direction must be i_owe or they_owe — got '${k.direction}'`,
        );
      }
      const due = k.due?.trim();
      if (due !== undefined && due !== "" && !/^\d{4}-\d{2}-\d{2}/.test(due)) {
        throw new ValidationError(
          `focus_digest asks[${i}].due needs a date like 2026-12-20 — got '${k.due}'`,
        );
      }
      return { title, person, direction, due: due || undefined };
    });

    // ---- person + item resolution, same rules the capture applies -----
    const rel = (pack.relations ?? []).find((r) => r.field === "participants");
    const personType =
      rel?.to?.length !== undefined && rel.to.length > 0
        ? typeSpec(pack, parseToType(rel.to[0]).type)
        : undefined;
    const candidatesOf = (s: string): string[] => {
      const m = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(s.trim());
      const raw = m ? [m[2], m[1].trim(), s.trim()] : [s.trim()];
      return [...new Set(raw.map((x) => x.toLowerCase()).filter(Boolean))];
    };
    const personNodes =
      personType === undefined
        ? []
        : [...this.index.items.values()].filter((i) => i.meta.type === personType.id);
    const personKeys = new Map<IndexedItem, Set<string>>(
      personNodes.map((i) => [
        i,
        new Set(keyValues(pack, i.meta).map((k) => k.toLowerCase())),
      ]),
    );
    const resolvePerson = (s: string): IndexedItem | undefined => {
      const cs = candidatesOf(s);
      for (const [i, keys] of personKeys) {
        if (cs.some((c) => keys.has(c))) return i;
      }
      return undefined;
    };
    const canonical = (s: string) => {
      const found = resolvePerson(s);
      return found === undefined ? s.trim() : String(found.meta.name ?? found.meta.id);
    };
    for (const p of persons) {
      if (resolvePerson(p.person) === undefined) {
        throw new ValidationError(
          `focus_digest persons: '${p.person}' resolves to no person card — name one of the participants`,
        );
      }
    }
    const itemType =
      pack.types.find((t) => t.claimable === true && t.files !== undefined) ??
      pack.types.find((t) => t.files !== undefined);
    if (asks.length && itemType?.files === undefined) {
      throw new ValidationError("the workspace pack declares no capturable item type");
    }
    const timelineSpec = streamSpec("timeline", pack);
    const timelineHeading =
      timelineSpec?.storage?.kind === "section" ? timelineSpec.storage.section! : "timeline";
    const digestSpec = streamSpec("conv_digest", pack);
    const digestHeading =
      digestSpec?.storage?.kind === "section" ? digestSpec.storage.section! : "conv_digest";
    const terminal = new Set(
      pack.statuses.filter((s) => s.terminal === true).map((s) => s.id),
    );

    const plansDir = this.wsr.ws.plansDir;
    const root = taskFolderOf(plansDir);
    const itemDir = asks.length ? documentGlobDir(root, itemType!.files as string) : "";
    const itemSuffix = asks.length ? basename(itemType!.files as string).replace(/^[*?]+/, "") : "";
    const writing = this.actorFor(actor);
    const who = writing.session;
    const machine = writing.machine;

    return await this.store.enqueue(async () => {
      const now = this.store.clock.iso();
      const convAbs = join(plansDir, it.path);
      const convDoc = parseDocFile(readFileSync(convAbs, "utf8"), convAbs);
      if ((getSection(convDoc, digestHeading) ?? "").match(/\bdigested\b/i)) {
        return { id: it.meta.id, skipped: true };
      }
      // ---- the conversation: summary body, state, the digest witness --
      setSection(convDoc, "Summary", `\n${summary}\n\n`);
      appendRecord(
        convDoc,
        "conv_digest",
        `- ${now} ${who} digested: summary, ${persons.length} timeline line(s), ${asks.length} draft ask(s)`,
        { node: it.meta.id, at: now, actor: { session: who, machine }, pack },
      );
      convDoc.meta = {
        ...convDoc.meta,
        ...(a.state !== undefined ? { state: a.state } : {}),
        updated: now,
      };
      await writeFileAtomic(convAbs, serializeMarkdown(convDoc));

      // ---- one dated timeline line per participant person -------------
      const timeline: { id: string; person: string }[] = [];
      for (const p of persons) {
        const pit = resolvePerson(p.person) as IndexedItem;
        const pAbs = join(plansDir, pit.path);
        const pDoc = parseDocFile(readFileSync(pAbs, "utf8"), pAbs);
        const seen = (getSection(pDoc, timelineHeading) ?? "").includes(it.meta.id);
        if (!seen) {
          appendRecord(
            pDoc,
            "timeline",
            `- ${now.slice(0, 10)} ${it.meta.id}: ${p.line}`,
            {
              node: pit.meta.id,
              at: now,
              actor: { session: who, machine },
              basis: { kind: "item", ref: it.meta.id },
              pack,
            },
          );
          pDoc.meta = { ...pDoc.meta, updated: now };
          await writeFileAtomic(pAbs, serializeMarkdown(pDoc));
          try {
            execFileSync("git", ["-C", plansDir, "add", "--", relative(plansDir, pAbs)], {
              windowsHide: true,
            });
          } catch {
            /* staging is best-effort — the next task-folder commit sweeps it */
          }
          await this.index.upsertFile(pAbs);
        }
        timeline.push({ id: pit.meta.id, person: String(pit.meta.name ?? pit.meta.id) });
      }

      // ---- one draft item per ask --------------------------------------
      const open = new Map<string, IndexedItem>();
      for (const i of this.index.items.values()) {
        if (i.meta.type !== itemType!.id || String(i.meta.source ?? "") !== it.meta.id) continue;
        if (terminal.has(i.meta.status)) continue;
        if (typeof i.meta.for === "string" && i.meta.for) open.set(`for:${i.meta.for}`, i);
        if (typeof i.meta.about_person === "string" && i.meta.about_person) {
          open.set(`about_person:${i.meta.about_person}`, i);
        }
      }
      if (asks.length) mkdirSync(itemDir, { recursive: true });
      const made: { id: string; title: string; for?: string; about_person?: string }[] = [];
      for (const k of asks) {
        const name = canonical(k.person);
        const field = k.direction === "they_owe" ? "for" : "about_person";
        const dup = open.get(`${field}:${name}`);
        if (dup !== undefined) {
          made.push({ id: dup.meta.id, title: dup.meta.title, [field]: name });
          continue;
        }
        const base =
          k.title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 48) || "item";
        let slug = base;
        for (
          let n = 2;
          existsSync(join(itemDir, `${slug}${itemSuffix}`)) || this.index.get(slug) !== undefined;
          n++
        ) {
          slug = `${base}-${n}`;
        }
        const meta = {
          id: slug,
          type: itemType!.id,
          title: k.title,
          // every ask lands in the inbox — the human confirms or drops it
          status: initialStatusOf(pack, itemType!.id),
          version: 1,
          created: now,
          updated: now,
          source: it.meta.id,
          ...(k.direction === "they_owe" ? { for: name } : { for: "me", about_person: name }),
          ...(k.due !== undefined ? { due: k.due } : {}),
        };
        const abs = join(itemDir, `${slug}${itemSuffix}`);
        const body =
          `${emitFrontmatter(meta)}# ${k.title}\n\n` +
          `Asked of the digest of ${it.meta.id} — confirm or drop.\n`;
        writeFileSync(abs, body);
        try {
          execFileSync("git", ["-C", plansDir, "add", "--", relative(plansDir, abs)], {
            windowsHide: true,
          });
        } catch {
          /* staging is best-effort — the next task-folder commit sweeps it */
        }
        await this.index.upsertFile(abs);
        open.set(`${field}:${name}`, this.index.get(slug) as IndexedItem);
        made.push({ id: slug, title: k.title, [field]: name });
      }

      try {
        execFileSync("git", ["-C", plansDir, "add", "--", relative(plansDir, convAbs)], {
          windowsHide: true,
        });
      } catch {
        /* staging is best-effort — the next task-folder commit sweeps it */
      }
      await this.index.upsertFile(convAbs);
      await this.store.logEvent({
        ts: now,
        actor: who,
        action: "conversation_digest",
        item: it.meta.id,
        note: `digested '${it.meta.title}': ${persons.length} timeline line(s), ${asks.length} draft ask(s)` +
          (a.state !== undefined ? `, state → ${a.state}` : ""),
      });
      return { id: it.meta.id, skipped: false, timeline, asks: made };
    });
  }

  /** A discussion's section body (TE-0160): the DISC file in overlay, the
   *  item file otherwise. */
  private async discussionSectionOf(it: IndexedItem, heading: string): Promise<string> {
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      const found = await resolveSource(this.wsr.ws.root, it.meta.id, it.meta.source);
      if (found) return sectionBody(found.text, heading) ?? "";
    }
    return it.sections.find((s) => s.heading.toLowerCase() === heading.toLowerCase())?.body ?? "";
  }

  /**
   * `promote` (TE-0160): a guideline or decision line out of a discussion,
   * as a pending candidate — nothing is written to lessons/ or decisions/
   * until the human settles it (the inbox lists it; /api/items/:id/promotions
   * /:n approves or rejects). The discussion's `## Actions` links the result.
   */
  async promote(
    actor: Session | "human",
    a: {
      id: string;
      section: string;
      line: string;
      to: string;
      domain?: string;
      /** TE-0768: the Apps the decision is about — App names or keys;
       *  absent inherits the discussion's own `apps` */
      apps?: string[];
    },
  ) {
    const it = this.item(a.id);
    if (it.meta.type !== DISCUSSION_TYPE) {
      throw new ValidationError(`promote: ${a.id} is a ${it.meta.type}, not a discussion`);
    }
    const section = a.section?.trim().toLowerCase();
    const heading =
      section === "guidelines" ? "Guidelines" : section === "decisions" ? "Decisions reached" : "";
    if (!heading) {
      throw new ValidationError("promote: section must be 'guidelines' or 'decisions'");
    }
    const to = a.to?.trim().toLowerCase();
    if (to !== "lesson" && to !== "decision") {
      throw new ValidationError("promote: 'to' must be lesson or decision");
    }
    const want = a.line.trim().replace(/^[-*]\s*/, "");
    if (!want) throw new ValidationError("promote needs {id, section, line, to}");
    const bullets = (await this.discussionSectionOf(it, heading))
      .split("\n")
      .map((l) => l.trim().replace(/^[-*]\s*/, ""))
      .filter(Boolean);
    // TE-0182: a bullet number ("3" → the third bullet), an exact copy, a
    // normalized match (case/whitespace) or a near match — not only exact.
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ");
    const byNumber = /^\d+$/.test(want) ? bullets[Number(want) - 1] : undefined;
    const exact = bullets.filter((b) => b === want);
    const same = bullets.filter((b) => norm(b) === norm(want));
    const contained = bullets.filter((b) => want.length >= 8 && b.includes(want));
    const matches = byNumber
      ? [byNumber]
      : exact.length
        ? exact
        : same.length
          ? same
          : contained;
    if (matches.length !== 1) {
      throw new ValidationError(
        matches.length > 1
          ? `promote: '${want}' matches ${matches.length} lines in ## ${heading} — give the whole line`
          : `promote: no such line in ## ${heading} — the section holds: ${bullets
              .map((b) => `"${b.slice(0, 60)}"`)
              .join(", ") || "(empty)"}`,
      );
    }
    const line = matches[0];
    const domain = a.domain?.trim()
      ? normalizeDomain(a.domain)
      : (it.meta.domains[0] ?? "");
    if (to === "lesson" && !domain) {
      throw new ValidationError("promote to lesson needs a domain — pass domain or tag the discussion");
    }
    // TE-0768: a promoted decision keeps the Apps it is about — the
    // caller's names win, else the discussion's own stored `apps`, else
    // (TE-0786) the discussion's resolved Apps; the same K-b write rules
    // refuse an unknown or ambiguous name here, not at settle time
    const storedApps = (it.meta as unknown as Record<string, unknown>).apps;
    const appsCheck = this.appsFieldCheck(
      this.index.packOf(it) ?? PACK,
      a.apps ??
        (Array.isArray(storedApps) ? storedApps : this.resolvedAppIds(it)),
      { title: it.meta.title, domains: it.meta.domains },
      `promote ${it.meta.id}`,
    );
    const who = actor === "human" ? "human" : actor.id;
    const now = this.clock.iso();
    const promos = (it.meta.promotions as Array<Record<string, unknown>> | undefined) ?? [];
    const n = promos.length + 1;
    const promo = {
      n,
      section,
      line,
      to,
      ...(domain ? { domain } : {}),
      ...(appsCheck.apps?.length ? { apps: appsCheck.apps } : {}),
      by: who,
      at: now,
      state: PROMO_PENDING,
    };
    const short = line.length > 60 ? `${line.slice(0, 60)}…` : line;
    const target =
      to === "lesson" ? `lesson candidate for #${domain}` : "decision draft";
    await this.store.recordPromotion(
      it.meta.id,
      {
        promo,
        action_line: `- promoted "${short}" → ${target} — pending the human's OK (${who}, ${now.slice(0, 16).replace("T", " ")})`,
      },
      this.actorFor(actor),
    );
    return {
      id: it.meta.id,
      promotion: promo,
      pending: `${target} — it waits in the inbox for the human`,
    };
  }

  /**
   * The human settles a promotion (TE-0160): approve materializes the
   * result — a lesson line that names the discussion, or a decision record
   * whose item is the discussion — then `## Actions` gets the result line.
   * Reject only marks the candidate.
   */
  async settlePromotion(id: string, n: number, verdict: "approved" | "rejected") {
    const it = this.item(id);
    const promos = (it.meta.promotions as Array<Record<string, unknown>> | undefined) ?? [];
    const promo = promos.find((p) => p.n === n);
    if (!promo) throw new NotFoundError(`${id}: no promotion #${n}`);
    if (promo.state !== PROMO_PENDING) {
      throw new InvalidError(`${id}: promotion #${n} is ${String(promo.state)} — already settled`);
    }
    const now = this.clock.iso();
    const line = String(promo.line);
    let result: string;
    let decisionId: string | undefined;
    let lessonDomain: string | undefined;
    let lessonAppended = false;
    if (verdict === "approved") {
      if (promo.to === "lesson") {
        lessonDomain = String(promo.domain);
        await appendLesson(
          this.wsr.ws.plansDir,
          lessonDomain,
          "human",
          `${line} (from ${it.meta.id})`,
          now,
          { machine: this.wsr.store.machine, basis: { kind: "item", ref: it.meta.id } },
        );
        lessonAppended = true;
        result = `lesson for #${lessonDomain}`;
      } else {
        decisionId = await this.nextDecisionId();
        result = `decision ${decisionId}`;
      }
    } else {
      result = "rejected";
    }
    // DE-0236: the settle step runs first. A failure there leaves no D-record
    // and no stray lesson line — the appended line is rolled back so a retry
    // cannot duplicate it.
    let meta: ItemMeta;
    try {
      meta = await this.store.settlePromotion(
        it.meta.id,
        n,
        {
          state: verdict,
          action_line: `- promotion #${n} ${verdict === "approved" ? `approved → ${result}` : "rejected"} (human, ${now.slice(0, 16).replace("T", " ")})`,
          ...(lessonAppended
            ? { commit_extra: [`lessons/${normalizeDomain(lessonDomain!)}.md`] }
            : {}),
        },
        this.actorFor("human"),
      );
    } catch (err) {
      if (lessonAppended) {
        const lessons = await readLessons(this.wsr.ws.plansDir, lessonDomain!);
        const suffix = `${line} (from ${it.meta.id})`;
        let at = -1;
        for (let i = lessons.length - 1; i >= 0; i--) {
          if (lessons[i].endsWith(suffix)) {
            at = i;
            break;
          }
        }
        if (at >= 0)
          await removeLesson(this.wsr.ws.plansDir, lessonDomain!, at + 1).catch(() => {});
        // a file our append created now holds only the header — remove it too
        if ((await readLessons(this.wsr.ws.plansDir, lessonDomain!)).length === 0)
          await unlink(join(this.wsr.ws.plansDir, "lessons", `${normalizeDomain(lessonDomain!)}.md`)).catch(
            () => {},
          );
      }
      throw err;
    }
    if (decisionId) {
      try {
        // TE-0768: the promo's validated `apps` ride onto the D-record
        const promoApps = Array.isArray(promo.apps)
          ? promo.apps.filter((x): x is string => typeof x === "string")
          : undefined;
        await this.humanPerform(it.meta.id, {
          type: "record_decision",
          decisionId,
          decisionTitle: line.length > 80 ? `${line.slice(0, 80)}…` : line,
          ...(promoApps?.length ? { apps: promoApps } : {}),
        });
      } catch (err) {
        // put the candidate back to pending so the human can try again
        await this.store.settlePromotion(
          it.meta.id,
          n,
          {
            state: PROMO_PENDING,
            action_line: `- promotion #${n} approval failed, back to pending (${now.slice(0, 16).replace("T", " ")})`,
          },
          this.actorFor("human"),
        );
        throw err;
      }
    }
    return { id: it.meta.id, promotion: n, verdict, result, meta };
  }

  private artifactFileExists(path: string): boolean {
    const clean = path.replace(/\\/g, "/");
    if (!clean || isAbsolute(clean) || clean.split("/").includes("..")) return false;
    if (clean.startsWith(".artifacts/")) return existsSync(join(this.wsr.ws.root, clean));
    return existsSync(join(this.wsr.ws.root, ".artifacts", clean)) || existsSync(join(this.wsr.ws.root, clean));
  }

  private artifactProvenance(it: IndexedItem, path: string): { machine?: string; at?: string } {
    const log_text = it.sections.find((s) => s.heading === "Log")?.body ?? "";
    const records = liveRecords("log", log_text, it.meta.id, this.index.packOf(it));
    const artifact_path = path.replace(/^\.artifacts\//, "");
    const needle = `attached .artifacts/${artifact_path}`;
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (record.body.includes(needle) || record.body.includes(`attached ${artifact_path}`)) {
        return { machine: record.actor.machine, at: record.at };
      }
    }
    return {};
  }

  private artifactWithLocation(it: IndexedItem, artifact: ItemArtifact): ItemArtifact {
    const provenance = this.artifactProvenance(it, artifact.path);
    return {
      ...artifact,
      local: this.artifactFileExists(artifact.path),
      machine: provenance.machine ?? "unknown",
      attached_at: provenance.at,
    };
  }

  /**
   * `## Artifacts` of one item, each tagged with its item id. Overlay reads
   * the task file (item files hold no body there); standard uses the parsed
   * item file. Own #tags win over the item's domains (parseArtifacts).
   */
  private async artifactsOfItem(it: IndexedItem): Promise<ItemArtifact[]> {
    if (this.wsr.ws.config.mode === "overlay" && it.meta.source) {
      const id = it.meta.id;
      const abs = join(this.wsr.ws.root, it.meta.source);
      const domains = JSON.stringify(it.meta.domains ?? []);
      let st: { mtimeMs: number; size: number } | undefined;
      try {
        st = statSync(abs);
      } catch {
        // recorded file gone — resolveSource walks the tree (no cache)
      }
      const hit = st && artifactsFileCache.get(abs);
      if (st && hit && hit.id === id && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.domains === domains)
        return hit.list;
      const found = await resolveSource(this.wsr.ws.root, id, it.meta.source);
      if (!found) return [];
      const list = parseArtifacts(sectionBody(found.text, "Artifacts"), it.meta.domains).map((a) => ({
        ...a,
        item: id,
        local: false,
      }));
      // cache only a read of the recorded file itself (not a moved hit)
      if (st && !found.moved) artifactsFileCache.set(abs, { id, mtimeMs: st.mtimeMs, size: st.size, domains, list });
      return list;
    }
    return it.artifacts.map((a) => ({ ...a, item: it.meta.id, local: false }));
  }

  /** True when some item's `## Artifacts` declares this exact path. */
  async isDeclaredArtifact(rel: string): Promise<boolean> {
    for (const it of this.index.items.values()) {
      if (isContainerType(it.meta.type)) continue;
      if ((await this.artifactsOfItem(it)).some((a) => a.path === rel)) return true;
    }
    return false;
  }

  /**
   * Resolve one artifact through the same containment rules the file route
   * always used: `.artifacts/` first, then a declared repo-relative path.
   */
  async artifactFileInfo(rel: string): Promise<{ real: string; path: string }> {
    const given = String(rel ?? "");
    if (
      !given ||
      given.split(/[\\/]/).includes("..") ||
      given.startsWith("/") ||
      /^[A-Za-z]:/.test(given)
    ) {
      throw new ForbiddenError(`artifact path escapes .artifacts/: ${given}`);
    }
    const path = normPath(given);
    if (!path) throw new ForbiddenError(`artifact path escapes .artifacts/: ${given}`);
    // declared artifact paths live in two places: attached files under
    // .artifacts/ (path rel to it), and plans-tree files an item's
    // ## Artifacts section names repo-relative (e.g. <project>/X.transcript.md).
    // The first serves as before; the second only when the path is declared.
    // .artifacts/ is tried first: the declared-path check reads every
    // item's task file, so it runs only when .artifacts/ has no such file
    // (an item page with 60 image tiles paid it 60 times before).
    const wsRoot = this.wsr.ws.root;
    let real: string | undefined;
    let escaped = false;
    const tryBase = (base: string) => {
      try {
        const cand = realpathSync(join(base, path));
        const realBase = realpathSync(base);
        if (cand === realBase || cand.startsWith(realBase + sep)) real = cand;
        else escaped = true;
      } catch {
        // not under this base
      }
    };
    tryBase(join(wsRoot, ".artifacts"));
    if (!real && !path.startsWith(".artifacts") && (await this.isDeclaredArtifact(path))) tryBase(wsRoot);
    if (!real) {
      if (escaped) throw new ForbiddenError(`artifact path escapes .artifacts/: ${path}`);
      throw new NotFoundError(`artifact not found: ${path}`);
    }
    return { real, path };
  }

  async artifactFileBytes(file: {
    real: string;
    path: string;
  }): Promise<{ real: string; path: string; bytes: Buffer; sha256: string }> {
    const bytes = await readFile(file.real);
    return { ...file, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  /**
   * Resolve and read one artifact. The sha256 travels with the bytes so
   * interactive approval can never be detached from the version it names
   * (TE-0876).
   */
  async artifactFile(rel: string): Promise<{ real: string; path: string; bytes: Buffer; sha256: string }> {
    return this.artifactFileBytes(await this.artifactFileInfo(rel));
  }

  /** The machine-local approval state of one exact HTML artifact version. */
  async artifactInteractiveState(rel: string): Promise<{
    workspace: string;
    path: string;
    sha256: string;
    approved: boolean;
    approved_at?: string;
  }> {
    const file = await this.artifactFile(rel);
    if (extname(file.real).toLowerCase() !== ".html") {
      throw new ValidationError(`interactive artifacts must be HTML files: ${file.path}`);
    }
    const approval = new ArtifactTrustStore(this.home).approval(this.wsr.ws.name, file.path, file.sha256);
    return {
      workspace: this.wsr.ws.name,
      path: file.path,
      sha256: file.sha256,
      approved: approval !== undefined,
      ...(approval ? { approved_at: approval.approved_at } : {}),
    };
  }

  /** True when this exact artifact byte version carries a machine-local human approval. */
  artifactVersionApproved(path: string, sha256: string): boolean {
    return new ArtifactTrustStore(this.home).approval(this.wsr.ws.name, path, sha256) !== undefined;
  }

  /**
   * Approve the current bytes of one HTML artifact for interactive serving.
   * The route is human-only; this method only records the exact digest it
   * read. `expectedSha256` lets the board refuse a file that changed after
   * it showed the approval state.
   */
  async approveInteractiveArtifact(rel: string, expectedSha256?: string) {
    const state = await this.artifactInteractiveState(rel);
    if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== state.sha256) {
      throw new ConflictError(`artifact '${state.path}' changed — read the current version before approving it`);
    }
    const record = await new ArtifactTrustStore(this.home).approve(
      state.workspace,
      state.path,
      state.sha256,
      this.clock.iso(),
    );
    return { ...state, approved: true, approved_at: record.approved_at };
  }

  /** Artifacts of an item; for an epic, of its descendants too (each with its item id). */
  async itemArtifacts(id: string) {
    const it = this.item(id);
    const itemId = it.meta.id;
    const ids = new Set(isContainerType(it.meta.type) ? [itemId, ...this.index.descendants(itemId)] : [itemId]);
    const out = [];
    for (const iid of ids) {
      const item = this.index.get(iid);
      if (item) out.push(...(await this.artifactsOfItem(item)).map((artifact) => this.artifactWithLocation(item, artifact)));
    }
    return out;
  }

  /** Every artifact in the workspace — the gallery; filter by effective domain and/or project. */
  async allArtifacts(filter: { domain?: string; project?: string } = {}) {
    const out = [];
    for (const it of this.index.items.values()) {
      if (isContainerType(it.meta.type)) continue;
      if (filter.project && it.meta.project !== filter.project) continue;
      for (const a of await this.artifactsOfItem(it)) {
        if (filter.domain && !a.domains.includes(filter.domain)) continue;
        out.push({
          ...this.artifactWithLocation(it, a),
          status: it.meta.status,
          project: it.meta.project,
          updated: it.meta.updated,
        });
      }
    }
    return out.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
  }

  /**
   * Import loose files from `.artifacts/` (GL-0121): a file named
   * `<prefix><digits>-<name>` attaches to item `<PREFIX>-<digits>` through
   * the same code as attach (caption = the file name). Root-level files move
   * to `.artifacts/<project>/`. `apply: false` only reports the plan;
   * unmatched and already-attached files are reported, never deleted.
   */
  async artifactsImport(apply: boolean, actor: Session | "human" = "human") {
    const { mkdir, readdir, rename } = await import("node:fs/promises");
    const { existsSync } = await import("node:fs");
    const { basename, dirname, join, relative, sep } = await import("node:path");
    const root = this.wsr.ws.root;
    const dir = join(root, ".artifacts");
    const out = {
      applied: apply,
      move: [] as string[],
      attach: [] as string[],
      already: [] as string[],
      no_item: [] as string[],
      errors: [] as string[],
    };
    if (!existsSync(dir)) return out;
    const files: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) files.push(p);
      }
    };
    await walk(dir);
    for (const abs of files.sort()) {
      const rel = relative(dir, abs).split(sep).join("/"); // path under .artifacts/
      const base = basename(abs);
      const m = /^([a-z]+)-?(\d+)-.+/i.exec(base);
      const id = m ? `${m[1]}-${m[2]}`.toUpperCase() : "";
      const it = id ? this.index.get(id) : undefined;
      if (!it) {
        out.no_item.push(rel);
        continue;
      }
      const project = it.meta.project ?? "_root";
      const target = rel.includes("/") ? rel : `${project}/${base}`;
      const attached = (await this.artifactsOfItem(it)).some((a) => a.path === target);
      if (attached) {
        out.already.push(target);
        continue;
      }
      if (target !== rel) {
        // a loose file at the root of .artifacts/ moves under <project>/;
        // a clash with different content is reported, never overwritten
        const absTarget = join(dir, target);
        if (existsSync(absTarget) && !(await readFile(absTarget)).equals(await readFile(abs))) {
          out.errors.push(`${rel}: ${target} exists with different content — left in place`);
          continue;
        }
        out.move.push(`${rel} → ${target}`);
        if (apply && !existsSync(absTarget)) {
          await mkdir(dirname(absTarget), { recursive: true });
          await rename(abs, absTarget);
        }
      }
      out.attach.push(`${id} ${target}`);
      if (apply) {
        try {
          await this.attach(id, actor, { path: `.artifacts/${target}`, caption: base });
        } catch (e) {
          out.errors.push(`${target}: ${(e as Error).message}`);
        }
      }
    }
    return out;
  }

  /** Agent asks the human to drop this item — advisory flag, status untouched. */
  async flagDrop(id: string, session: Session, reason?: string) {
    const it = this.item(id);
    return this.store.perform(id, it.meta.version, this.actorFor(session), {
      type: "flag_drop",
      reason,
    });
  }

  /**
   * TE-0237: the agent's self-eject from auto-dispatch — sets
   * dispatch_blocked on an item the session holds. The state machine
   * refuses a non-holder; only the human's `te dispatch unblock` lifts it.
   */
  async dispatchBlock(id: string, session: Session, reason: string) {
    const it = this.item(id);
    return this.store.perform(id, it.meta.version, this.actorFor(session), {
      type: "dispatch_block",
      reason,
    });
  }

  /** Human dismisses a drop flag — the item stays. */
  async unflagDrop(id: string) {
    return this.humanPerform(id, {
      type: "unflag_drop",
    });
  }

  /**
   * TE-0762: only a human sets the cross-cutting mark on an item that is
   * not a draft — an agent's rescope/edit adding it there is refused. On
   * a draft the agent may write it; the human confirms it by approving.
   */
  private assertCrossCuttingMark(
    actor: Session | "human",
    it: IndexedItem,
    touches: string[] | undefined,
  ): void {
    if (actor === "human" || touches === undefined) return;
    if (!touches.some((t) => crossCuttingMark(t) !== undefined)) return;
    if (it.meta.status === DRAFT_STATUS) return;
    throw new ForbiddenError(
      `cross-cutting mark on ${it.meta.id} (${it.meta.status}) — only the human sets it on a non-draft; ask ${it.meta.id} or have the human move it to draft`,
    );
  }

  /**
   * Change a draft's scope (Touches line, extra acceptance). Only drafts: a
   * human moving an item back to draft is the go-ahead to rescope it. Agents
   * need a tier above light (the dispatcher doesn't plan); it stays a draft —
   * the human approves the new scope.
   */
  async rescope(
    id: string,
    actor: Session | "human",
    change: { touches?: string[]; addAcceptance?: string[]; reason: string },
  ): Promise<{ path: string; warnings?: string[] }> {
    const it = this.item(id);
    this.assertCrossCuttingMark(actor, it, change.touches);
    if (actor !== "human" && actor.tier === "light") {
      throw new ForbiddenError(
        "rescope needs a standard- or heavy-tier session (planner), not light",
      ).withNext(`query {status:"${READY_STATUS}"}`);
    }
    if (!change.touches && !change.addAcceptance?.length) {
      throw new ValidationError("rescope: give touches and/or add_acceptance").withNext(
        `edit ${id} {reason, touches|add_acceptance}`,
      );
    }
    // TE-0766: the same Touches→App rules propose enforces — an unknown or
    // ambiguous prefix refuses naming the nearest App, a case-only miss
    // stores the App key's own case, empty/TBD Touches only warns
    let touches = change.touches;
    let warning: string | undefined;
    let focusWarn: string | undefined;
    if (change.touches !== undefined) {
      const chk = this.touchesAppCheck(
        this.index.packOf(it) ?? PACK,
        it.meta.type,
        change.touches,
        { title: it.meta.title, domains: it.meta.domains },
        `rescope ${id}`,
      );
      touches = chk.touches;
      warning = chk.warning;
      // TE-0794: a Touches App outside the session focus warns — locked refuses
      const focusApps = this.focusAppIdSet(actor === "human" ? undefined : actor);
      const draftApps = this.touchesAppIds(this.index.packOf(it) ?? PACK, touches);
      const outside = focusApps
        ? draftApps.filter((a) => !focusApps.has(a.toLowerCase()))
        : [];
      focusWarn = this.focusOutside(
        actor === "human" ? undefined : actor,
        outside.length
          ? [`rescope ${id} touches Apps ${outside.join(", ")}`]
          : [],
        (line) => new ForbiddenError(line),
      );
    }
    let r: { path: string };
    try {
      r = await this.store.rescope(id, { ...change, touches }, this.actorFor(actor));
    } catch (e) {
      // store.rescope refuses a non-draft — the human moves it back to draft
      if (e instanceof TeError && !e.next) e.withNext(`ask ${id} {question}`);
      throw e;
    }
    // TE-0767: the rescope may have changed the resolved Apps — union
    // their domains into the stored set after the write, while the
    // index's resolved_apps is fresh. Add only, never remove.
    await this.syncAppDomains(id);
    const warnings = [warning, focusWarn].filter((w): w is string => w !== undefined);
    return warnings.length ? { ...r, warnings } : r;
  }

  /**
   * Rewrite a draft — any field of it. Drafts only (a non-draft must be
   * moved back to draft by the human first); agents need a planner tier.
   * depends_on/parent refs are checked here (existence, self, cycles incl.
   * linked workspaces); the store writes and logs. It stays a draft.
   */
  async editDraft(
    id: string,
    actor: Session | "human",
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
      /** replaces the `## Checks` section (GL-0348); [] or null clears it */
      checks?: Check[] | null;
    },
  ): Promise<{ path?: string; warnings?: string[] }> {
    const existing = this.item(id);
    this.assertCrossCuttingMark(actor, existing, change.touches);
    if (actor !== "human" && actor.tier === "light") {
      throw new ForbiddenError(
        "edit needs a standard- or heavy-tier session (planner), not light",
      ).withNext(`query {status:"${READY_STATUS}"}`);
    }
    if (!change.reason?.trim()) {
      throw new ValidationError("edit needs a reason").withNext(`edit ${id} {reason, ...}`);
    }
    const { reason: _reason, ...fields } = change;
    if (!Object.values(fields).some((v) => v !== undefined)) {
      throw new ValidationError("edit: give at least one field to change").withNext(`edit ${id}`);
    }
    if (change.depends_on) this.assertDeps(id, change.depends_on);
    if (change.parent) this.assertParent(id, change.parent);
    if (change.feature) {
      const it = this.item(id);
      if (!isContainerType(it.meta.type)) {
        throw new ValidationError(
          `edit: only a plan (epic) names a feature — ${id} is a ${it.meta.type}`,
        );
      }
      this.assertFeature(change.feature);
    }
    if (change.relates) this.assertRefs(id, change.relates);
    if (change.found_by) this.assertFoundBy(id, change.found_by);
    // TE-0538 / SV2: a relation's shape map refuses a wrong-typed edge —
    // the reply names the allowed target types
    const shapeWrites: Record<string, unknown> = {};
    if (change.depends_on) shapeWrites.depends_on = change.depends_on;
    if (change.parent) shapeWrites.parent = change.parent;
    if (change.feature) shapeWrites.feature = change.feature;
    if (change.relates) shapeWrites.relates = change.relates;
    if (change.found_by) shapeWrites.found_by = change.found_by;
    this.assertRelationShape(
      this.index.packOf(existing) ?? PACK,
      existing.meta.type,
      shapeWrites,
      this.shapeRefResolver(),
      `edit ${id}`,
    );
    for (const t of change.targets ?? []) parseTargetRef(t); // throws on a bad ref
    // TE-0766: the same Touches→App rules propose enforces — an unknown or
    // ambiguous prefix refuses naming the nearest App, a case-only miss
    // stores the App key's own case, empty/TBD Touches only warns
    let touchesNorm = change.touches;
    let warning: string | undefined;
    if (change.touches !== undefined) {
      const chk = this.touchesAppCheck(
        this.index.packOf(existing) ?? PACK,
        existing.meta.type,
        change.touches,
        { title: existing.meta.title, domains: existing.meta.domains },
        `edit ${id}`,
      );
      touchesNorm = chk.touches;
      warning = chk.warning;
    }
    // TE-0342: a checks or touches change is checked against the item's
    // resulting checks+touches — the same rules propose enforces, so a
    // fault never lands only to be reported by validate later
    if (change.checks !== undefined || change.touches !== undefined) {
      // TE-0608 / RL4: rule-carried checks are daemon-synthesized, not
      // file content — checkFaults judges the file's own checks only.
      const checks =
        change.checks === undefined
          ? (await this.checksOf(existing)).checks.filter((c) => c.rule_id === undefined)
          : (change.checks ?? []);
      const touches =
        change.touches === undefined
          ? await this.touchesOf(existing)
          : parseTouches(`touches: ${(touchesNorm ?? []).join("; ")}`);
      for (const fault of checkFaults(checks, touches)) {
        throw new ValidationError(`edit ${id}: ${fault}`);
      }
    }
    let r: { path?: string };
    try {
      r = await this.store.editDraft(id, { ...change, touches: touchesNorm }, this.actorFor(actor));
    } catch (e) {
      // store.editDraft refuses a non-draft — the human moves it back to draft
      if (e instanceof TeError && !e.next) e.withNext(`ask ${id} {question}`);
      throw e;
    }
    // TE-0767: the edit may have changed the resolved Apps — union their
    // domains into the stored set after the write, while the index's
    // resolved_apps reflects the new Touches. Add only, never remove.
    await this.syncAppDomains(id);
    // TEO-0016: a member's new depends_on edge, or a found_by edge that names one, grows the batch.
    if (change.depends_on !== undefined || change.found_by !== undefined) await this.batchGrowthSweep(actor);
    return warning ? { ...r, warnings: [warning] } : r;
  }

  /** Human: replace an item's depends_on (any status). Refs + cycles checked here. */
  async setDepends(id: string, dependsOn: string[]) {
    const it = this.item(id);
    this.assertDeps(id, dependsOn);
    this.assertRelationShape(
      this.index.packOf(it) ?? PACK,
      it.meta.type,
      { depends_on: dependsOn },
      this.shapeRefResolver(),
      `setDepends ${id}`,
    );
    const r = await this.store.setDepends(id, dependsOn, this.actorFor("human"));
    // TEO-0016: a new depends_on edge of a batch member grows the batch.
    await this.batchGrowthSweep("human");
    return r;
  }

  /** Human: replace an item's relates (any status). Reference-only refs checked here. */
  async setRelates(id: string, relates: string[]) {
    const it = this.item(id);
    this.assertRefs(id, relates);
    this.assertRelationShape(
      this.index.packOf(it) ?? PACK,
      it.meta.type,
      { relates },
      this.shapeRefResolver(),
      `setRelates ${id}`,
    );
    return this.store.setRelates(id, relates, this.actorFor("human"));
  }

  /** Human: replace an item's found_by (any status). Reference only — checked here. */
  async setFoundBy(id: string, foundBy: string[]) {
    const it = this.item(id);
    this.assertFoundBy(id, foundBy);
    this.assertRelationShape(
      this.index.packOf(it) ?? PACK,
      it.meta.type,
      { found_by: foundBy },
      this.shapeRefResolver(),
      `setFoundBy ${id}`,
    );
    const r = await this.store.setFoundBy(id, foundBy, this.actorFor("human"));
    // TEO-0016: a found_by edge that names a batch member grows the batch.
    await this.batchGrowthSweep("human");
    return r;
  }

  /**
   * TE-0658: the fields a human may set on this node — the pack type's
   * `editable:` list resolved to specs with the stored value, for the
   * Fields panel and `te set`. A type with no list answers [].
   */
  editableFieldsOf(it: IndexedItem) {
    const pack = this.index.packOf(it);
    const type = pack?.types.find((t) => t.id === it.meta.type);
    if (pack === undefined || type?.editable === undefined) return [];
    return type.editable.map((name) => {
      const spec = (pack.node_fields ?? {})[name] ?? pack.fields[name];
      return {
        name,
        kind: spec?.kind ?? "string",
        optional: spec?.optional === true,
        items: spec?.items,
        label: spec?.label,
        values: editableEnumValues(pack, spec),
        value: (it.meta as Record<string, unknown>)[name],
      };
    });
  }

  /**
   * TE-0662: the date-position key a layout tone map reads — overdue
   * before today, today on it, soon within the next 7 days, future
   * beyond. Days compare on the UTC calendar against the Clock; an
   * unparseable or absent value has no position.
   */
  private layoutDateKey(value: unknown): string | undefined {
    if (typeof value !== "string" || value === "") return undefined;
    const time = Date.parse(value);
    if (Number.isNaN(time)) return undefined;
    const now = new Date(this.clock.now());
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const day = new Date(time);
    const date = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    const diff = Math.round((date - today) / 86_400_000);
    if (diff < 0) return "overdue";
    if (diff === 0) return "today";
    if (diff <= 7) return "soon";
    return "future";
  }

  /**
   * TE-0662/TE-0665: the pack-declared item layout resolved for this
   * node — `header` chips and block entries, the `strip` band, the
   * ordered page `blocks`, the `body`/`deps` options, the foldable
   * `sections` and the `agent_fold` list. Field entries carry the field
   * spec (name, kind, label, enum values), the stored value, the widget
   * and the tone the value maps to now — `tone` is the theme tone name,
   * `tone_key` the map key the value matched (an enum/boolean value, or
   * a date position computed against the Clock; a range reads its end
   * date). `editable` marks entries whose field sits on the type's
   * `editable:` list, and `rest` lists the editable fields no layout
   * entry places, in the editable_fields shape, for the Fields panel.
   * Sections whose `show_when` does not match the item's status, and
   * entries with `hide_empty` and no value, are left out. A type with
   * no `layout:` — or a layout that leaves a block control undeclared —
   * resolves to the default item-page layout, never null.
   */
  layoutOf(it: IndexedItem) {
    const pack = this.index.packOf(it);
    const type = pack?.types.find((t) => t.id === it.meta.type);
    const layout = type?.layout;
    const meta = it.meta as Record<string, unknown>;
    const editable = new Set(type?.editable ?? []);
    const fieldSpec = (name: string) => (pack?.node_fields ?? {})[name] ?? pack?.fields[name];
    const namesOf = (en: LayoutEntrySpec): string[] => {
      if (typeof en === "string") return [en];
      if (en.block !== undefined) return [];
      return en.fields ?? [en.field as string];
    };
    // kernel blocks the declared layout places explicitly — an
    // undeclared key's default fills around them, never on top of them
    const explicitBlocks = new Set<string>();
    const noteDeclaredBlock = (en: LayoutEntrySpec) => {
      if (typeof en !== "string" && en.block !== undefined) explicitBlocks.add(en.block);
    };
    for (const en of [...(layout?.header ?? []), ...(layout?.strip ?? [])]) noteDeclaredBlock(en);
    for (const block of layout?.blocks ?? []) explicitBlocks.add(block);
    for (const sec of layout?.sections ?? []) {
      if (typeof sec === "string") explicitBlocks.add(sec);
      else for (const en of sec.fields) noteDeclaredBlock(en);
    }
    const headerEntries =
      layout?.header ?? (explicitBlocks.has("dispatch_badge") ? [] : DEFAULT_ITEM_LAYOUT.header);
    const stripEntries = layout?.strip ?? [];
    const blocksList = layout?.blocks ?? DEFAULT_ITEM_LAYOUT.blocks.filter((b) => !explicitBlocks.has(b));
    const sectionSpecs: (string | LayoutSectionSpec)[] =
      layout?.sections ?? DEFAULT_ITEM_LAYOUT.sections.filter((s) => !explicitBlocks.has(s));
    // every field name the layout places — shown or filtered out — so
    // `rest` holds only the editable fields no entry claims
    const placed = new Set<string>();
    for (const en of [
      ...headerEntries,
      ...stripEntries,
      ...sectionSpecs.flatMap((sec) => (typeof sec === "string" ? [] : sec.fields)),
    ]) {
      for (const name of namesOf(en)) placed.add(name);
    }
    // the kernel blocks this layout actually places — an inherited
    // agent_fold names only these, so the fold never points at a block
    // the page does not draw
    const placedBlocks = new Set<string>();
    const noteBlock = (en: LayoutEntrySpec) => {
      if (typeof en !== "string" && en.block !== undefined) placedBlocks.add(en.block);
    };
    for (const en of [...headerEntries, ...stripEntries]) noteBlock(en);
    for (const block of blocksList) placedBlocks.add(block);
    for (const sec of sectionSpecs) {
      if (typeof sec === "string") placedBlocks.add(sec);
      else for (const en of sec.fields) noteBlock(en);
    }
    const hasValue = (v: unknown) =>
      v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
    const resolveEntry = (en: LayoutEntrySpec) => {
      if (typeof en !== "string" && en.block !== undefined) return { block: en.block };
      const obj = typeof en === "string" ? undefined : en;
      const names = namesOf(en);
      const specs = names.map(fieldSpec);
      const values = names.map((n) => meta[n]);
      if (obj?.hide_empty === true && !values.some(hasValue)) return null;
      const fspec = specs[0];
      const pair = names.length === 2;
      const widget =
        pair
          ? "range"
          : (obj?.widget ?? layoutDefaultWidget(fspec?.kind ?? "string", fspec?.items));
      // the tone key the value matches now — enum/boolean values key the
      // map directly; a date (or a range's end date) keys it by position
      let toneKey: string | undefined;
      if (obj?.tone !== undefined) {
        if (widget === "range" || specs.every((s) => s?.kind === "date")) {
          toneKey = this.layoutDateKey(values[values.length - 1]);
        } else {
          const v = values[0];
          toneKey = v === undefined || v === null ? undefined : String(v);
        }
      }
      const tone = toneKey !== undefined ? obj?.tone?.[toneKey] : undefined;
      return {
        name: pair ? names.join(" + ") : names[0],
        fields: names,
        kind: fspec?.kind ?? "string",
        label: obj?.label ?? fspec?.label,
        values: pack === undefined ? [] : editableEnumValues(pack, fspec),
        value: pair ? values : values[0],
        widget,
        ...(toneKey !== undefined ? { tone_key: toneKey } : {}),
        ...(tone !== undefined ? { tone } : {}),
        editable: names.every((n) => editable.has(n)),
        ...(obj?.icon !== undefined ? { icon: obj.icon } : {}),
        ...(obj?.span !== undefined ? { span: obj.span } : {}),
        ...(obj?.relative !== undefined ? { relative: obj.relative } : {}),
      };
    };
    const resolveAll = (list: LayoutEntrySpec[] | undefined) =>
      (list ?? []).flatMap((en) => {
        const entry = resolveEntry(en);
        return entry === null ? [] : [entry];
      });
    const status = it.meta.status;
    const sections: (string | Record<string, unknown>)[] = [];
    for (const sec of sectionSpecs) {
      if (typeof sec === "string") {
        sections.push(sec);
        continue;
      }
      if (sec.show_when !== undefined && !sec.show_when.status.includes(status)) continue;
      if (
        sec.hide_empty === true &&
        !sec.fields.some((en) => namesOf(en).some((n) => hasValue(meta[n])))
      ) {
        continue;
      }
      sections.push({
        id: sec.id,
        ...(sec.label !== undefined ? { label: sec.label } : {}),
        ...(sec.hint !== undefined ? { hint: sec.hint } : {}),
        ...(sec.open !== undefined ? { open: sec.open } : {}),
        ...(sec.columns !== undefined ? { columns: sec.columns } : {}),
        ...(sec.hide_empty !== undefined ? { hide_empty: sec.hide_empty } : {}),
        fields: resolveAll(sec.fields),
      });
    }
    return {
      header: resolveAll(headerEntries),
      strip: resolveAll(stripEntries),
      blocks: [...blocksList],
      body: { tabs: [...(layout?.body?.tabs ?? DEFAULT_ITEM_LAYOUT.body.tabs)] },
      deps: { gate: layout?.deps?.gate ?? DEFAULT_ITEM_LAYOUT.deps.gate },
      sections,
      agent_fold: (layout?.agent_fold ?? DEFAULT_ITEM_LAYOUT.agent_fold).filter((b) =>
        placedBlocks.has(b),
      ),
      rest: this.editableFieldsOf(it).filter((f) => !placed.has(f.name)),
    };
  }

  /**
   * TE-0658: `POST /api/items/<id>/fields` — set the pack-declared
   * editable fields in one write. Every name must sit on the type's
   * `editable:` list and every value must fit the field's declared
   * kind; a refusal names the field. `null` clears an optional field.
   * One annotate call carries the whole patch and one Log line naming
   * each field's old and new value, so `te why <id> <field>` resolves.
   */
  async setFields(id: string, patch: Record<string, unknown>) {
    const it = this.item(id);
    const pack = this.index.packOf(it);
    if (pack === undefined) throw new ValidationError(`${id} belongs to no pack`);
    const type = pack.types.find((t) => t.id === it.meta.type);
    const editable = new Set(type?.editable ?? []);
    if (!editable.size) {
      throw new ValidationError(`${id} (${it.meta.type}) declares no editable fields`);
    }
    const current = it.meta as Record<string, unknown>;
    const metaPatch: Record<string, unknown> = {};
    const changes: string[] = [];
    for (const [name, raw] of Object.entries(patch)) {
      if (name === "mandate") continue;
      if (!editable.has(name)) {
        throw new ValidationError(`'${name}' is not an editable field of ${it.meta.type}`);
      }
      const spec = (pack.node_fields ?? {})[name] ?? pack.fields[name];
      if (spec === undefined) {
        throw new ValidationError(`'${name}' is not a declared field of ${it.meta.type}`);
      }
      const shown = (v: unknown) => (v === undefined ? "(unset)" : typeof v === "string" ? v : JSON.stringify(v));
      if (raw === null) {
        if (spec.optional !== true) {
          throw new ValidationError(`'${name}' is not optional — null may not clear it`);
        }
        if (current[name] === undefined) continue;
        metaPatch[name] = undefined;
        changes.push(`${name}: ${shown(current[name])} → (cleared)`);
        continue;
      }
      const value = this.checkEditableValue(pack, name, spec, raw, id);
      if (JSON.stringify(value) === JSON.stringify(current[name])) continue;
      metaPatch[name] = value;
      changes.push(`${name}: ${shown(current[name])} → ${shown(value)}`);
    }
    if (!changes.length) {
      if (Object.keys(patch).every((k) => k === "mandate")) {
        throw new ValidationError("fields needs at least one field=value");
      }
      return { meta: it.meta };
    }
    const meta = await this.store.annotate(id, {
      heading: "Log",
      lines: [`- ${this.store.clock.iso()} human set ${changes.join("; ")}`],
      metaPatch,
      actor: { kind: "human", session: "human", machine: this.store.machine },
    });
    return { meta };
  }

  /**
   * One editable value against its FieldSpec kind — the reason names the
   * field. Scalars arrive as JSON from the web and as strings from
   * `te set`, so int/number/boolean take their string forms too.
   */
  private checkEditableValue(
    pack: Pack,
    name: string,
    spec: FieldSpec,
    raw: unknown,
    itemId: string,
  ): unknown {
    const bad = (why: string) => new ValidationError(`'${name}' ${why}`);
    const oneOf = (allowed: string[]) =>
      bad(`must be one of ${allowed.join(", ")} — got '${String(raw)}'`);
    switch (spec.kind) {
      case "date": {
        if (typeof raw !== "string") throw bad(`needs a date — got ${JSON.stringify(raw)}`);
        const text = raw.trim();
        if (!/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(text) || Number.isNaN(Date.parse(text))) {
          throw bad(`needs a date like 2026-12-20 — got '${raw}'`);
        }
        return text;
      }
      case "enum": {
        if (typeof raw !== "string") throw bad(`needs one of its values — got ${JSON.stringify(raw)}`);
        const allowed = editableEnumValues(pack, spec);
        const hit = allowed.find((v) => v.toLowerCase() === raw.trim().toLowerCase());
        if (hit === undefined) throw oneOf(allowed);
        return hit;
      }
      case "int":
      case "number": {
        let n: number;
        if (typeof raw === "number") n = raw;
        else if (typeof raw === "string" && raw.trim() !== "" && !Number.isNaN(Number(raw))) n = Number(raw);
        else throw bad(`needs a ${spec.kind} — got '${String(raw)}'`);
        if (spec.kind === "int" && !Number.isInteger(n)) throw bad(`needs a whole number — got '${raw}'`);
        if (spec.min !== undefined && n < spec.min) throw bad(`must be >= ${spec.min} — got ${n}`);
        if (spec.max !== undefined && n > spec.max) throw bad(`must be <= ${spec.max} — got ${n}`);
        return n;
      }
      case "boolean": {
        if (typeof raw === "boolean") return raw;
        if (typeof raw === "string") {
          const v = raw.trim().toLowerCase();
          if (v === "true") return true;
          if (v === "false") return false;
        }
        throw bad(`needs true or false — got '${String(raw)}'`);
      }
      case "string": {
        if (typeof raw !== "string") throw bad(`needs a string — got ${JSON.stringify(raw)}`);
        return raw;
      }
      case "ref":
        return this.checkEditableRef(name, raw, itemId);
      case "array": {
        if (!Array.isArray(raw)) throw bad(`needs a list — got ${JSON.stringify(raw)}`);
        if (spec.items === "ref") {
          return raw.map((v) => this.checkEditableRef(name, v, itemId));
        }
        if (spec.items === "object") {
          return raw.map((v) => {
            if (typeof v !== "object" || v === null || Array.isArray(v)) {
              throw bad(`needs a list of objects — got ${JSON.stringify(v)}`);
            }
            return v;
          });
        }
        return raw.map((v) => {
          if (typeof v !== "string") throw bad(`needs a list of strings — got ${JSON.stringify(v)}`);
          return v;
        });
      }
      case "object": {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          throw bad(`needs an object — got ${JSON.stringify(raw)}`);
        }
        return raw;
      }
      default:
        throw bad(`has kind '${spec.kind}' — not editable`);
    }
  }

  /** A ref-kind value must name a node that exists — here or a linked workspace. */
  private checkEditableRef(name: string, raw: unknown, itemId: string): string {
    const bad = (why: string) => new ValidationError(`'${name}' ${why}`);
    if (typeof raw !== "string" || !raw.trim()) throw bad(`needs an item ref — got ${JSON.stringify(raw)}`);
    const text = raw.trim();
    let parsed: { workspace?: string; id: string };
    try {
      parsed = parseItemRef(text);
    } catch {
      // doc-node ids are slugs the ITEM_REF shape does not cover — the
      // index lookup below is the real check
      parsed = { id: text };
    }
    const wsName = this.wsr.ws.config.name;
    const here = parsed.workspace === undefined || parsed.workspace === wsName;
    if (!here) {
      if (this.links?.statusOf(text) === undefined) throw bad(`ref '${text}' names no node`);
      return text;
    }
    if (parsed.id === itemId) throw bad(`may not reference itself`);
    if (this.index.get(parsed.id) === undefined) throw bad(`ref '${text}' names no node`);
    return text;
  }

  /**
   * found_by refs: each must parse and name an existing item (local index or
   * a linked workspace), and not the item itself. An unknown id is a
   * VALIDATION error. Reference only — no cycle checks, never ordering.
   */
  private assertFoundBy(id: string, refs: string[]) {
    const wsName = this.wsr.ws.config.name;
    for (const r of refs) {
      const parsed = parseItemRef(r); // throws ValidationError on bad refs
      const here = parsed.workspace === undefined || parsed.workspace === wsName;
      if (here && parsed.id === id)
        throw new ValidationError(`found_by: ${id} may not reference itself`);
      if (here ? !this.index.get(parsed.id) : this.links?.statusOf(r) === undefined) {
        throw new ValidationError(`found_by: unknown item ${r}`).withNext("query — find the real id");
      }
    }
  }

  /**
   * Loose refs (relates): each must parse, exist (local index or a linked
   * workspace) and not be the item itself. No cycle checks — relates is
   * reference only, never ordering.
   */
  private assertRefs(id: string, refs: string[]) {
    const wsName = this.wsr.ws.config.name;
    for (const r of refs) {
      const parsed = parseItemRef(r); // throws ValidationError on bad refs
      const here = parsed.workspace === undefined || parsed.workspace === wsName;
      if (here && parsed.id === id) {
        throw new ValidationError(`relates: ${id} may not reference itself`);
      }
      if (here) this.item(parsed.id);
      else if (this.links?.statusOf(r) === undefined) {
        throw new NotFoundError(`reference ${r} not found`).withNext("query — find the real id");
      }
    }
  }

  /**
   * depends_on refs: each must parse, name an item of this workspace and
   * not be the item itself; and none may already depend on `id` — adding
   * such an edge would close a dependency cycle. TE-0703: a `ws:ID` ref is
   * refused — a workspace never waits on state it does not own; relates,
   * found_by and parent keep cross-workspace refs (reference only).
   */
  private assertDeps(id: string, refs: string[]) {
    const wsName = this.wsr.ws.config.name;
    for (const r of refs) {
      const parsed = parseItemRef(r); // throws ValidationError on bad refs
      if (parsed.workspace) {
        throw new ValidationError(
          `a dependency must be an item in this workspace (${wsName}) — run ${teCommand(`mirror ${r}`, wsName)} (human)`,
        );
      }
      if (parsed.id === id) {
        throw new ValidationError(`depends_on: ${id} may not depend on itself`);
      }
      this.item(parsed.id);
    }
    // a new dep closes a cycle iff `id` is reachable from it via depends_on
    const seen = new Set<string>();
    const stack = refs.map((r) => parseItemRef(r));
    while (stack.length) {
      const cur = stack.pop()!;
      const key = `${cur.workspace ?? ""}:${cur.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const here = cur.workspace === undefined || cur.workspace === wsName;
      if (here && cur.id === id) {
        throw new ValidationError(`depends_on cycle: ${id} is an ancestor of ${cur.id}`);
      }
      const deps = here
        ? this.index.get(cur.id)?.meta.depends_on
        : this.links?.index(cur.workspace!)?.get(cur.id)?.meta.depends_on;
      for (const d of deps ?? []) {
        try {
          stack.push(parseItemRef(d));
        } catch {
          /* dangling refs can't close a cycle */
        }
      }
    }
  }

  /**
   * TE-0538 / SV2: resolve a stored ref to the target node's {pack, type}
   * for the shape check — a local id reads this index, a `ws:` ref reads
   * the linked workspace's index; undefined when the ref cannot be judged
   * here (a missing node is the existence checks' finding, not a shape
   * break).
   */
  private shapeRefResolver(): (ref: string) => { pack?: string; type: string } | undefined {
    const wsName = this.wsr.ws.config.name;
    return (ref) => {
      let p;
      try {
        p = parseItemRef(ref);
      } catch {
        return undefined;
      }
      if (p.workspace !== undefined && p.workspace !== wsName) {
        const fi = this.links?.index(p.workspace);
        const n = fi?.get(p.id);
        return n ? { pack: n.pack ?? fi?.pack, type: n.meta.type } : undefined;
      }
      const n = this.index.get(p.id);
      return n ? { pack: n.pack ?? this.index.pack, type: n.meta.type } : undefined;
    };
  }

  /** The pack a type belongs to — the loaded pack declaring it, else the module pack. */
  private packForType(type: string): Pack {
    return this.index.loadedPacks().find((p) => typeSpec(p, type) !== undefined) ?? PACK;
  }

  /**
   * TE-0538 / SV2: a relation's `shape` map refuses a write that would put
   * a wrong-typed target under a listed source type — the refusal names
   * the allowed target types. Only a (relation, source type) pair the map
   * governs is checked; every other pair keeps the relation's `to` rule.
   * `writes` maps field name → the value being stored; `resolve` turns a
   * stored ref into the target's {pack, type}.
   */
  private assertRelationShape(
    pack: Pack,
    sourceType: string,
    writes: Record<string, unknown>,
    resolve: (ref: string) => { pack?: string; type: string } | undefined,
    what: string,
  ): void {
    for (const rel of pack.relations ?? []) {
      const allowed = rel.shape?.[sourceType];
      const raw = writes[rel.field];
      if (allowed === undefined || raw === undefined) continue;
      const refs = (Array.isArray(raw) ? raw : [raw])
        .map(edgeRef)
        .filter((x): x is string => typeof x === "string");
      for (const ref of refs) {
        const node = resolve(ref);
        if (node === undefined) continue;
        if (shapeAllowed(rel, pack.name, sourceType, node) === false) {
          throw new ValidationError(
            `${what}: '${rel.field}' ref '${ref}' targets '${node.type}' — ` +
              `'${sourceType}' may only point at ${allowed.join(", ")} ('${rel.id}' shape)`,
          );
        }
      }
    }
  }

  /**
   * Parent refs: must parse, exist (local index or a linked workspace), and
   * not make `id` its own ancestor — walking the new parent's ancestor
   * chain (local + linked) must never reach `id`.
   */
  private assertParent(id: string, parent: string) {
    const parsed = parseItemRef(parent); // throws ValidationError on bad refs
    const wsName = this.wsr.ws.config.name;
    if (parsed.workspace === undefined || parsed.workspace === wsName) this.item(parsed.id);
    else if (this.links?.statusOf(parent) === undefined) {
      throw new NotFoundError(`parent ${parent} not found`).withNext("query — find the real id");
    }
    // refuse a parent cycle: walk the new ancestor chain (local + linked)
    const seen = new Set<string>();
    let cur: { workspace?: string; id: string } | undefined = parsed;
    while (cur) {
      const key = `${cur.workspace ?? ""}:${cur.id}`;
      if (seen.has(key)) break;
      seen.add(key);
      const here = cur.workspace === undefined || cur.workspace === wsName;
      if (here && cur.id === id) {
        throw new ValidationError(`parent cycle: ${id} is an ancestor of ${parent}`);
      }
      const anc = here
        ? this.index.get(cur.id)?.meta.parent
        : this.links?.index(cur.workspace!)?.get(cur.id)?.meta.parent;
      if (!anc) break;
      try {
        cur = parseItemRef(anc);
      } catch {
        break;
      }
    }
  }

  /**
   * A feature ref: must parse, exist (local index or a linked workspace) and
   * name a feature item — nothing else may sit on that end of the edge.
   */
  private assertFeature(feature: string) {
    const parsed = parseItemRef(feature); // throws ValidationError on bad refs
    const wsName = this.wsr.ws.config.name;
    const here = parsed.workspace === undefined || parsed.workspace === wsName;
    if (here) this.item(parsed.id);
    else if (this.links?.statusOf(feature) === undefined) {
      throw new NotFoundError(`feature ${feature} not found`).withNext("query — find the real id");
    }
    const type = here
      ? this.index.get(parsed.id)?.meta.type
      : this.links?.index(parsed.workspace!)?.get(parsed.id)?.meta.type;
    if (type !== FEATURE_TYPE) {
      throw new ValidationError(`feature '${feature}' does not name a feature item`);
    }
  }

  /** Human: remove a note block, identified by its `**ts · who**` header. */
  async removeNote(id: string, note: { ts: string; who: string; body?: string }) {
    this.item(id);
    return this.store.removeNote(id, note, this.actorFor("human"));
  }

  /** Human: when may this item's dependents start — "done" (key task), "review", or default. */
  async setUnblocksOn(id: string, on: UnblocksOn | "default") {
    this.item(id);
    return this.store.setUnblocksOn(id, on === "default" ? undefined : on, this.actorFor("human"));
  }

  /**
   * Human: set or clear an item's parent epic (`undefined` clears). Validates
   * the ref, existence (local index or linked workspace), self-parenting and
   * ancestor cycles — including chains that cross a linked workspace.
   */
  async setParent(id: string, parent: string | undefined) {
    const it = this.item(id);
    if (parent !== undefined) {
      this.assertParent(id, parent);
      this.assertRelationShape(
        this.index.packOf(it) ?? PACK,
        it.meta.type,
        { parent },
        this.shapeRefResolver(),
        `setParent ${id}`,
      );
    }
    return this.store.setParent(id, parent, this.actorFor("human"));
  }

  /**
   * Human: set or clear an epic's feature edge (`undefined` clears) — the
   * human-controlled way for a plan that already exists to name the feature
   * it delivers. The same rules propose enforces (GL-0331): only an epic
   * names a feature, and the named item must be a feature.
   */
  async setFeature(id: string, feature: string | undefined) {
    const it = this.item(id);
    if (feature !== undefined) {
      if (!isContainerType(it.meta.type)) {
        throw new ValidationError(
          `feature: only a plan (epic) names a feature — ${id} is a ${it.meta.type}`,
        );
      }
      this.assertFeature(feature);
      this.assertRelationShape(
        this.index.packOf(it) ?? PACK,
        it.meta.type,
        { feature },
        this.shapeRefResolver(),
        `setFeature ${id}`,
      );
    }
    return this.store.setFeature(id, feature, this.actorFor("human"));
  }

  async undrop(id: string) {
    return this.humanPerform(id, { type: "undrop" });
  }

  async humanClaim(id: string) {
    const it = this.item(id);
    const now = this.clock.iso();
    const claim: Claim = {
      item: id,
      holder: "human",
      actor: "human",
      machine: this.wsr.store.machine,
      targets: it.meta.targets,
      claimed_at: now,
      last_seen: now,
      paths: await plannedPaths(this.wsr.ws, id, it.meta.targets),
    };
    const r = await this.humanPerform(
      id,
      { type: "claim", claim },
      // a human claim locks paths against agents — it must not trample a
      // live agent claim either
      { guard: this.overlapGuard(it.meta, undefined, id) },
    );
    try {
      const { resumed } = await setupWork(this.wsr.ws, id, claim, this.home);
      for (const res of resumed) {
        await this.store.annotate(id, {
          heading: "Log",
          lines: [`- resumed prior work on branch ${res.branch} (@${res.resource})`],
        });
      }
    } catch (e) {
      await this.release(id, "human", `setup failed: ${(e as Error).message}`).catch(() => {});
      throw e;
    }
    return r;
  }

  async renumber(oldId: string, newId: string) {
    const r = await doRenumber(this.wsr.ws.plansDir, oldId, newId);
    // daemon writes — mark them so the watcher doesn't re-detect human edits
    for (const { from, to } of r.renamedFiles) {
      this.store.onFileWrite?.(from, null);
      const c = await readFile(to, "utf8").catch(() => null);
      if (c !== null) this.store.onFileWrite?.(to, c);
      this.store.idx.removeFile(from);
    }
    // reload touched files
    for (const f of r.changedFiles) {
      const c = await readFile(f, "utf8").catch(() => null);
      if (c !== null) this.store.onFileWrite?.(f, c);
      await this.store.idx.upsertFile(f);
    }
    return r;
  }
}

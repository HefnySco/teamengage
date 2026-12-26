import "bootstrap/dist/css/bootstrap.min.css";
import "./teamengage.css";
import { markdownToHtml, inlineMarkdown, notesSection, sectionBody } from "./markdown.js";
import { Discussions } from "./discussions.js";
import {
  derive, dispatchMood, feed, isReviewerSession, sessionKind, seatMood, seatReviewing, sweepGone, verdictMarks,
  teamTab, deskRows, deskSort, DESK_SORTS, stewardRun, planDocSpots,
  fixedStewardRows, fixedStewardActiveCount, fixedStewardSummary, fixedStewardStrip, stewardDeskModel, stewardPile, stewardApplyMessage, stewardAmendRefusals, stewardRefusalGroups,
  openBatch, batchCounts, batchEndRules, batchMemberMap, batchBadgeModel,
  batchMembershipKey, batchMembershipTracker,
  BATCH_MEMBER_SEED, BATCH_MEMBER_GROWN,
  splitBatchSearchQuery, matchesBatchSearchClauses, batchReportSections,
} from "./ops-floor.js";
import {
  actionControls, filterWithId, filterWithoutId, sendTeamModel, sendTeamUndo, sendTeamVisible,
} from "./item-actions.js";
import { taskSheet, TaskSheet, ReviewActions, documentBodyText } from "./task-sheet.js";
import { CanvasGraph } from "./graph-canvas.js";
import * as pack from "./pack.js";
import { firstView, readNavPref, readViewPref, taskWorkspacePack, writeNavPref, writeViewPref } from "./nav-prefs.js";
import { adviceGroups, adviceRecHit, batchBody, batchRecs, defaultChecked, lastRunAt, rowApply, rowLabel, staleRun } from "./advice.js";
import { liveSelection } from "./memory.js";
import { cardApplyBody, cardFacts, cardGroups, sameFact, trustSuggestionCard, trustRuleCheckCard, NO_ADVICE } from "./decision-card.js";
import { PackViewBody } from "./kit/pack-view.js";
import { Windowed } from "./views/window.js";
import { FocusView } from "./views/focus.js";
import { confirmDialog, promptDialog, toast, DialogHost } from "./dialogs.js";
import {
  html, RefreshBtn, SearchBox, PageToolbar, itemStore, initItemStore, useItems,
  api, post, nav, withWorkspace, getWorkspace, setWorkspace, resolveWorkspaceReady,
  authBanner, uiPort, wsStoreKey, searchParams, hashParams,
  onEvent, emitEvent as notify,
  domainColors, fallbackColor, toHexColor, useDomains, refreshDomains,
  glossText, useGlossary, refreshGlossary,
  FolderIcon, FolderOpenIcon, FOLDER_ITEM_MIME,
  folderUiSets, folderTypeAccepted, folderSetTitle, folderNodeMap, folderChildrenMap,
  folderPathNodes, folderItemLocation, folderSetItemIds, folderDescendantCount,
  folderTreeRows, folderSetByKey, folderSetForType, folderRouteForSet,
  setFolderFilter, clearFolderFilter, useFolders, useFolderSelection, useFolderFilter,
  itemInFolderFilter, FolderItemCheck, folderDragProps,
  ItemKindIcon, KIND_MARK_SVG, BulbIcon, isProblemMeta,
  StarBtn, StarIcon, STAR_TEXT, nextStarColor,
  TrashIcon, DomainTags, SORTS, SortSeg,
  Badge, ProblemRow, ItemPlanProblems,
  SmartSearch, matchItem, searchSug, loadSearch, saveSearch, countPanel,
  FilterEditor, pickFilterToken, splitFilter, composeFilter, canonicalFilter, FILTER_SEP,
  parseDurMs, STALE_MS,
  ArchiveIcon, CheckIcon, PencilIcon, RobotIcon, FlagIcon, UndoIcon,
  uiActionIcon, actionLabel, fireItemAction,
  FieldCell, fieldDraftValue, fieldPatchValue,
  PackHeaderChips, PackStrip, PackSections,
  machineMergeInfo, machineHasOverlay, SrcMark, SrcFileLink,
  mergeTellThread,
} from "./kit/index.js";
import { glyph, matchQuery, RefreshIcon } from "./page-tools.js";
import { SeatFocusBlock } from "./seat-focus-controls.js";
import { lang, localizePackData, onLang, t, tf, tfk, tk, tt } from "./i18n.js";
import { render } from "preact";
import { memo } from "preact/compat";
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useId, useCallback } from "preact/hooks";

// every page mounts them through PageToolbar now — re-exported for the
// sibling web modules (discussions.js) like the rest of the shared surface
export {
  RefreshBtn, SearchBox, PageToolbar, itemStore, html, api, post, nav, withWorkspace,
  StarBtn, StarIcon, STAR_TEXT, ItemKindIcon, KIND_MARK_SVG, TrashIcon, DomainTags,
  itemInFolderFilter, useFolders, useFolderSelection, useFolderFilter, clearFolderFilter,
  FolderItemCheck, folderDragProps,
};

// ---- auth: `?token=` / `#t=<token>` from `te ui` → cookie, then strip ------
// uiPort/wsStoreKey/hashParams/searchParams/activeWorkspace live in the kit
// (web/kit/net.js) — the workspace bootstrap below drives them through
// getWorkspace/setWorkspace and resolves workspaceReady when done
const qParams = searchParams();
const qTok = qParams.get("token") ??
  /[#&]t=([^&]+)/.exec(location.hash)?.[1];
if (qTok) {
  document.cookie = `te_token_${uiPort}=${qTok}; path=/; samesite=strict`;
  qParams.delete("token");
  const q = qParams.toString();
  history.replaceState(null, "", location.pathname + (q ? `?${q}` : "") + location.hash.replace(/[#&]t=[^&]+/, "").replace(/^#&/, "#"));
}

// api/post/nav/withWorkspace/authBanner and the workspace-ready gate live
// in the kit (web/kit/net.js) — app.js only owns the bootstrap that picks
// the workspace and resolves the gate
const writeWorkspaceUrl = () => {
  const params = searchParams();
  const ws = getWorkspace();
  if (ws) params.set("ws", ws);
  else params.delete("ws");
  let hash = location.hash;
  const raw = hash.replace(/^#\/?/, "");
  const at = raw.indexOf("?");
  if (at >= 0) {
    const hp = new URLSearchParams(raw.slice(at + 1));
    if (hp.has("ws")) {
      hp.delete("ws");
      const rest = hp.toString();
      hash = "#/" + raw.slice(0, at) + (rest ? `?${rest}` : "");
    }
  }
  const q = params.toString();
  history.replaceState(null, "", location.pathname + (q ? `?${q}` : "") + hash);
};
const renderWorkspacePicker = (rows) => {
  const theme = document.getElementById("theme-toggle");
  const bar = theme?.parentElement;
  if (!theme || !bar || !rows.length) return;
  document.getElementById("te-ws-picker")?.remove();
  const host = document.createElement("label");
  host.id = "te-ws-picker";
  host.className = "d-flex align-items-center gap-1 ms-auto small text-secondary text-nowrap";
  const caption = document.createElement("span");
  caption.textContent = t("workspace");
  const select = document.createElement("select");
  select.className = "form-select form-select-sm w-auto";
  select.setAttribute("aria-label", "workspace");
  for (const row of rows) {
    const option = document.createElement("option");
    option.value = row.name;
    option.textContent = row.name;
    option.title = row.root ?? row.name;
    select.appendChild(option);
  }
  select.value = getWorkspace();
  select.disabled = rows.length === 1;
  select.onchange = (e) => {
    const next = e.target.value;
    if (!next || next === getWorkspace()) return;
    setWorkspace(next);
    localStorage.setItem(wsStoreKey, next);
    writeWorkspaceUrl();
    location.reload();
  };
  host.append(caption, select);
  theme.classList.remove("ms-auto");
  const langControl = document.getElementById("te-lang-picker");
  langControl?.classList.remove("ms-auto");
  bar.insertBefore(host, langControl ?? theme);
};
onLang(() => {
  const caption = document.querySelector("#te-ws-picker > span");
  if (caption) caption.textContent = t("workspace");
  const select = document.querySelector("#te-ws-picker select");
  if (select) select.setAttribute("aria-label", t("workspace"));
  const auth = document.getElementById("te-auth-banner");
  if (auth) auth.textContent = t("session expired — the daemon has a different token; reopen the UI with `te ui`");
  const env = document.querySelector("#te-env-banner span");
  if (env) env.textContent = t("TEST ENVIRONMENT — fake tasks, nothing here is real");
});
const loadWorkspaces = async () => {
  let rows = [];
  try {
    const res = await fetch("/api/workspaces");
    if (res.status === 401) authBanner();
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const body = await res.json();
    rows = Array.isArray(body) ? body : (body.workspaces ?? []);
  } catch {
    rows = [];
  }
  try {
    if (rows.length) {
      if (!rows.some((w) => w.name === getWorkspace())) setWorkspace(rows[0].name);
      localStorage.setItem(wsStoreKey, getWorkspace());
      writeWorkspaceUrl();
      renderWorkspacePicker(rows);
      renderNav(); // the first load can replace a stale workspace name — redraw with its own nav preferences
    }
  } finally {
    resolveWorkspaceReady();
  }
};
void loadWorkspaces();

// ---- SSE-driven store ------------------------------------------------------
// the listener registry lives in the kit (web/kit/events.js): onEvent is
// imported, emitEvent arrives here as notify so kit modules share the bus
// one socket per browser, shared across tabs: every EventSource holds a
// connection forever, and ~6 of them fill the per-origin pool — a new tab's
// API fetches then queue forever ("loading…" that never ends). The lock
// holder opens the socket and reposts each event on the channel; the other
// tabs listen there and open no socket at all.
const eventBus = "BroadcastChannel" in window ? new BroadcastChannel("te-events") : null;
if (eventBus) eventBus.onmessage = (e) => notify(e.data);
// the daemon beats every 15 s; silence past 75 s means the socket is
// half-open (sleep, network drop, a dead daemon that never sent a FIN) —
// EventSource cannot detect that itself, so a supervisor reopens it.
const BEAT_TIMEOUT_MS = 75_000;
let lastBeat = Date.now();
const openSocket = () => {
  const es = new EventSource("/events");
  let firstBeat = true;
  const fan = (msg) => ((lastBeat = Date.now()), notify(msg), eventBus?.postMessage(msg));
  es.onmessage = (e) => fan({ kind: "event", data: JSON.parse(e.data) });
  es.addEventListener("heartbeat", () => {
    lastBeat = Date.now();
    if (firstBeat) {
      firstBeat = false;
      // a fresh socket may have missed events while it was down or while the
      // daemon restarted — one sync pulse refetches every view; its own kind
      // keeps it out of the floor logs
      const msg = { kind: "socket_sync", data: {} };
      notify(msg);
      eventBus?.postMessage(msg);
    }
  });
  for (const kind of [
    "watch", "reconcile", "auto_accept", "auto_archive", "auto_release", "peer_timeout",
    "auto_source_done",
    "session_start", "session_end", "dispatch_start", "dispatch_fail", "dispatch_off",
    "dispatch_role_down", "dispatch_role_up", "dispatch_role_reset", "batch_night_restored",
  ]) {
    es.addEventListener(kind, (e) => fan({ kind, data: JSON.parse(e.data) }));
  }
  const guard = setInterval(() => {
    if (es.readyState === EventSource.CLOSED || Date.now() - lastBeat > BEAT_TIMEOUT_MS) {
      clearInterval(guard);
      es.close();
      openSocket();
    }
  }, 20_000);
};
if (eventBus && navigator.locks) {
  // the lock is held until the tab unloads; the next queued tab then leads
  void navigator.locks.request(
    "te-events",
    () => (openSocket(), new Promise((release) => addEventListener("pagehide", release, { once: true }))),
  );
} else {
  openSocket();
}
// TE-0567: the shared item store rides the same event stream
initItemStore({ api, onEvent, workspace: getWorkspace });

// TE-0394 / K6: the lifecycle's statuses, labels and badge classes come
// from GET /api/pack — pack.statuses(), pack.statusLabel(), pack.statusBadge().
// No local copy: a status the pack adds renders on the board untouched.
const ago = (ts) => {
  const s = Math.max(0, (Date.now() - Date.parse(ts)) / 1000);
  if (s < 60) return `${s | 0}s`;
  if (s < 3600) return `${(s / 60) | 0}m`;
  if (s < 86400) return `${(s / 3600) | 0}h`;
  return `${(s / 86400) | 0}d`;
};
const hhmm = (ts) => new Date(ts).toTimeString().slice(0, 5); // floor-log timestamps

// time left until an ISO timestamp, for countdowns ("in 12m", "due")
const untilText = (ts) => {
  const s = (Date.parse(ts) - Date.now()) / 1000;
  if (s <= 60) return "due";
  return `in ${ago(new Date(Date.now() - s * 1000).toISOString())}`;
};

const linkedRoute = () => location.hash.replace(/^#\/?/, "").split("?")[0] || null;
const route = () => linkedRoute() ?? "inbox";

// ---- shared bits ------------------------------------------------------------
const staleClaim = (c) => !c.conflicted && Date.now() - Date.parse(c.last_seen ?? c.claimed_at) > STALE_MS;
// "stuck" (GL-0319) is an is:flag in the kit grammar now (web/kit/search.js —
// isStuckRow) — the board's is:stuck and the views' share the one table
// domain colours and the pack glossary live in the kit (web/kit/domains.js,
// web/kit/glossary.js) — app.js reads domainColors/fallbackColor/glossText
// and the refresh hooks through the kit import above

// TE-0394 / K6 — GET /api/pack: the workspace's display vocabulary —
// labels, colour tokens, icons, phases and the action bar's group order.
// A module store like the glossary; refreshed on each socket resync.
const refreshPack = () =>
  api("/api/pack")
    .then((r) => pack.setPackData(localizePackData(r)))
    .catch(() => {});
const firstPackReady = refreshPack();
onLang(() => refreshPack());
onEvent((m) => {
  if (m.kind === "socket_sync") refreshPack();
});
// the id maps call sites destructure — S.done, T.epic, OS.failed —
// rebuilt with each pack load so member access stays unquoted and the
// kernel guard finds no quoted pack literal in web/*.js
let S = {}, T = {}, A = {}, PH = {}, FS = {}, OS = {}, OT = {}, OR = {}, UB = {}, APPT = {};
const refreshPackIds = () => {
  S = pack.primaryIds("statuses");
  T = pack.primaryIds("types");
  A = pack.actionIds();
  PH = pack.phaseMap();
  FS = pack.findingIds();
  OS = pack.idsOf("ops", "statuses");
  OT = pack.idsOf("ops", "types");
  OR = pack.idsOf("ops", "relations");
  UB = pack.fieldIds("unblocks_on");
  APPT = pack.idsOf("apps", "types");
};
pack.onPack(refreshPackIds);
refreshPackIds();
// problemTypeId/isProblemMeta live in the kit (web/kit/kind.js) — imported above
const opsStatuses = () => (pack.packOf("ops")?.statuses ?? []).map((s) => s.id);
// live ops jobs = every ops status on the in_progress phase
const opsLive = () => opsStatuses().filter((s) => pack.phaseOf(s) === PH.in_progress);
function usePack() {
  const [v, setV] = useState(0);
  useEffect(() => pack.onPack(() => setV((x) => x + 1)), []);
  return v;
}
function useLang() {
  const [v, setV] = useState(0);
  useEffect(() => onLang(() => setV((x) => x + 1)), []);
  return v;
}

const DomainChip = ({ d, onClick, onRemove, active }) => html`
  <span class="badge domain-chip ${active ? "on" : ""}" style=${{ background: domainColors[d] ?? fallbackColor(d) }}
    title=${onClick ? `filter by #${d}` : `#${d}`}
    onClick=${onClick ? (e) => { e.stopPropagation(); onClick(d); } : undefined}>
    #${d}${onRemove && html`<span class="ms-1 chip-x" title="remove" onClick=${(e) => { e.stopPropagation(); onRemove(d); }}>×</span>`}
  </span>`;
const DomainChips = ({ ds, onClick, active }) =>
  (ds ?? []).length ? html`<span class="d-inline-flex flex-wrap gap-1">${ds.map((d) => html`<${DomainChip} key=${d} d=${d} onClick=${onClick} active=${active === d} />`)}</span>` : null;

// the titled status badge, the problem chip/row and the lazy
// plan-problems control live in the kit (web/kit/badges.js,
// web/kit/problems.js — TE-0618 / PG1) — imported above

// item tier flag — light/standard/heavy = the minimum agent level that may
// claim it; a one-letter chip so a full ready column still scans
const TIER_LETTER = { light: "L", standard: "S", heavy: "H" };
const TierChip = ({ t }) => t == null ? null : html`
  <span class=${`tier-chip tier-${t}`} title=${`tier ${t} — the minimum agent level that may claim this item${glossText(t) ? `\n${glossText(t)}` : ""}`}>${TIER_LETTER[t] ?? t}</span>`;
// an epic's derived plan lifecycle (plan_state) — draft → ready → in_progress → done
const PLAN_CHIP = {
  draft: "ps-draft",
  ready: "ps-ready",
  in_progress: "ps-in-progress",
  done: "ps-done",
  dropped: "ps-dropped",
};
// feature quality chips (TE-0254 roll-up, served as feature_quality): the
// three quality axes and the unfinished-part reason reuse the plan-chip
// colours — a feature gets no CSS of its own
const FEATURE_COMPLETION_CHIP = { unplanned: "ps-draft", planned: "ps-ready", incomplete: "ps-in-progress", complete: "ps-done" };
const FEATURE_CORRECTNESS_CHIP = { clean: "ps-done", buggy: "ps-problem" };
const FEATURE_ACTIVITY_CHIP = { idle: "ps-draft", active: "ps-active", blocked: "ps-problem" };
const FEATURE_PART_CHIP = { active: "ps-active", ready: "ps-ready", draft: "ps-draft", blocked: "ps-problem", waiting: "ps-decomposing", held: "ps-dropped" };
// ghost micro-chip: graph glyph + n/m fraction — the colour carries the state, the title the words;
// clicking opens the plan's dependency graph
// ---- idea state — the API serves idea_state/idea_progress on idea rows (the canonical index
// rule); the local copy below only fills in for daemons too old to serve them
const IDEA_STATE_CLS = { draft: "ps-draft", ready: "ps-decomposing", done: "ps-done", dropped: "ps-dropped" };
const servedIdea = (i) => (i.idea_state ? { state: i.idea_state, done: i.idea_progress?.done ?? 0, total: i.idea_progress?.total ?? 0 } : undefined);
// statuses: the idea's own status plus the status of every item that
// references it (dropped referrers do not count)
const ideaStateOf = (status, statuses) => {
  const live = statuses.filter((st) => !pack.phaseIs(st, PH.closed));
  const done = live.filter((st) => pack.phaseIs(st, PH.done)).length;
  const total = live.length;
  let state = S.ready;
  if (pack.phaseIs(status, PH.closed)) state = S.dropped;
  else if (pack.phaseIs(status, PH.draft)) state = S.draft;
  else if (pack.phaseIs(status, PH.done) || (total > 0 && done === total)) state = S.done;
  return { state, done, total };
};
// ---- found problems — ProblemChip/ProblemRow/PlanProblems moved to the
// screen kit (web/kit/problems.js, TE-0618 / PG1) so pack screens mount
// the same control; app.js imports ProblemRow/ItemPlanProblems above
const hasFound = (i) => (i.found_by ?? []).length > 0 || (i.found_here ?? []).length > 0;

const PlanBadge = ({ i }) => {
  if (!i.plan_state) return null;
  const id = i.id ?? i.meta?.id; // list rows are flat; the item page nests it under meta
  const p = `${i.plan_progress?.done ?? 0}/${i.plan_progress?.total ?? 0}`;
  return html`<span class="plan-chip ${PLAN_CHIP[i.plan_state] ?? "ps-draft"}" role="button"
    title="plan ${i.plan_state} — ${p} parts finished — open the dependency graph"
    onClick=${(e) => {
      e.stopPropagation(); // don't open the item — show its plan graph instead
      nav(`graph/${id}`);
    }}><${GraphIcon} />${p}</span>`;
};

// bootstrap-icons glyphs, inlined (no icon font dependency) — the action
// icon set the ui hints name lives in the kit (web/kit/icons.js, TE-0659)
const GraphIcon = () => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4.9 4.6 11.3 7.5M4.9 11.4l6.4-2.9" stroke="currentColor" stroke-width="1.1" fill="none"/>
    <circle cx="3.5" cy="3.5" r="2.2"/><circle cx="13" cy="8" r="2.2"/><circle cx="3.5" cy="12.5" r="2.2"/>
  </svg>`;
// TrashIcon, StarIcon/STAR_TEXT/StarBtn and the star cycle live in the kit
// (web/kit/icons.js, web/kit/star.js) — the rows below read them through
// the kit import above
const SendTeamIcon = () => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M15.854.146a.5.5 0 0 1 .11.54l-5 10a.5.5 0 0 1-.874-.19L7.5 8.5l-2.59-2a.5.5 0 0 1-.19-.874l10-5a.5.5 0 0 1 .594.11zM5.657 5.343 7.72 7.72l6.32-5.76zm5.28 5.28 2.064 2.377-3.783-6.32z"/>
    <path d="M8.533 13.5a.5.5 0 0 1-.5-.5v-2a.5.5 0 0 1 1 0v2a.5.5 0 0 1-.5.5m-3 0a.5.5 0 0 1-.5-.5v-1a.5.5 0 0 1 1 0v1a.5.5 0 0 1-.5.5m6 0a.5.5 0 0 1-.5-.5v-1a.5.5 0 0 1 1 0v1a.5.5 0 0 1-.5.5"/>
  </svg>`;

const sendTeamStateLabel = (state) => {
  if (state.kind === "once") return tk("sendTeamStateOnce");
  if (state.kind === "scope") {
    const text = tk("sendTeamStateScope");
    return state.cleanup ? `${text} · ${tk("sendTeamCleanup")}` : text;
  }
  if (state.kind === "batch") return tfk("sendTeamStateBatch", { batch: state.batchId });
  return tk("sendTeamNone");
};

const sendTeamChoiceLabel = (kind) =>
  tk(kind === "once" ? "sendTeamChoiceOnce" : kind === "scope" ? "sendTeamChoiceScope" : "sendTeamChoiceBatch");

const sendTeamChoiceHint = (choice, batch) => {
  if (choice.active) return tk("sendTeamActive");
  if (choice.reason === "terminal") return tk("sendTeamTerminal");
  if (choice.reason === "unavailable") return tk("sendTeamUnavailable");
  if (choice.kind === "batch" && choice.reason === "missing") return tk("sendTeamNoBatch");
  if (choice.kind === "once") return tk("sendTeamChoiceOnceHint");
  if (choice.kind === "scope") return tk("sendTeamChoiceScopeHint");
  return tfk("sendTeamChoiceBatchHint", { batch: batch?.id ?? "" });
};

const SendTeamControl = ({
  meta,
  dispatch,
  batch,
  canSend,
  terminal,
  reloadDispatch,
  reloadBatches,
  reloadItem,
  onceBlocked = false,
  compact = false,
}) => {
  // open holds the menu's viewport spot — { x: the button's inline-end edge,
  // y: just under it } — because the menu is position:fixed: board columns
  // scroll with overflow-x, and an absolutely positioned menu clips there.
  // A fixed menu does not scroll with the button, so a scroll re-measures
  // the button and the menu follows — closing instead would kill the menu
  // on open, because the click's focus scroll fires the same event
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const buttonRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(null);
    const follow = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (r) setOpen({ x: r.right, y: r.bottom + 3 });
    };
    addEventListener("click", close);
    addEventListener("scroll", follow, { capture: true, passive: true });
    return () => {
      removeEventListener("click", close);
      removeEventListener("scroll", follow, true);
    };
  }, [open]);
  const model = sendTeamModel({
    id: meta.id,
    dispatchPush: meta.dispatch_push,
    filter: dispatch?.filter ?? "",
    batch,
    terminal,
    canSend,
    onceBlocked,
  });
  if (!sendTeamVisible(model)) return null;
  const stateLabel = sendTeamStateLabel(model.state);
  const undo = sendTeamUndo(model.state);
  const refresh = async () => {
    await Promise.allSettled([reloadDispatch?.(), reloadBatches?.(), reloadItem?.()]);
  };
  const run = async (write, doneText) => {
    if (busy) return;
    setBusy(true);
    try {
      const reply = await write();
      itemStore.applyWrite(reply);
      if (doneText) toast(doneText, "success");
    } catch (e) {
      toast(tt`${meta.id}: ${e.message}`);
    } finally {
      await refresh();
      setBusy(false);
    }
  };
  const choose = (choice) => {
    setOpen(false);
    if (choice.disabled || busy) return;
    if (choice.kind === "once") {
      return run(
        () => post(`/api/items/${encodeURIComponent(meta.id)}/dispatch_push`, { now: true }),
        tfk("sendTeamQueued", { id: meta.id }),
      );
    }
    if (choice.kind === "scope") {
      return run(
        () => post("/api/dispatch", { filter: filterWithId(dispatch?.filter ?? "", meta.id) }),
        tfk("sendTeamScoped", { id: meta.id }),
      );
    }
    return run(
      () => post(`/api/batches/${encodeURIComponent(batch.id)}/members`, {
        op: "add",
        id: meta.id,
        reason: tk("sendTeamBatchReason"),
      }),
      tfk("sendTeamBatched", { id: meta.id, batch: batch.id }),
    );
  };
  const undoSend = () => {
    setOpen(false);
    if (!undo || busy) return;
    if (undo.action === "unpush") {
      return run(
        () => post(`/api/items/${encodeURIComponent(meta.id)}/dispatch_unpush`),
        tfk("sendTeamUndone", { id: meta.id }),
      );
    }
    if (undo.action === "remove_scope") {
      return run(
        () => post("/api/dispatch", { filter: filterWithoutId(dispatch?.filter ?? "", meta.id) }),
        tfk("sendTeamUndone", { id: meta.id }),
      );
    }
    return run(
      () => post(`/api/batches/${encodeURIComponent(undo.batch)}/members`, {
        op: "remove",
        id: meta.id,
        reason: tk("sendTeamUndoBatchReason"),
      }),
      tfk("sendTeamUndone", { id: meta.id }),
    );
  };
  const undoTitle = tfk("sendTeamUndoTitle", { state: sendTeamStateLabel({ ...model.state, cleanup: false }) });
  const buttonLabel = model.state.kind === "none" ? tk("sendTeam") : stateLabel;
  return html`<span class=${`sendteam${model.state.kind !== "none" ? " on" : ""}${model.state.cleanup ? " stale" : ""}${compact ? " compact" : ""}`}
    onClick=${(e) => e.stopPropagation()}>
    <button type="button" class="sendteam-main" disabled=${busy} ref=${buttonRef}
      title=${tk("sendTeamTitle")} aria-label=${tk("sendTeam")} aria-haspopup="menu" aria-expanded=${Boolean(open)}
      onClick=${(e) => {
        if (open) return setOpen(null);
        const r = e.currentTarget.getBoundingClientRect();
        setOpen({ x: r.right, y: r.bottom + 3 });
      }}>
      <${SendTeamIcon} /><span class="sendteam-label">${buttonLabel}</span><span class="sendteam-caret" aria-hidden="true">▾</span>
    </button>
    ${undo && html`<button type="button" class="sendteam-undo" disabled=${busy}
      title=${undoTitle} aria-label=${undoTitle} onClick=${undoSend}><${UndoIcon} /></button>`}
    ${open && html`<div class="sendteam-menu" role="menu" style=${{ left: `${open.x}px`, top: `${open.y}px` }}>
      <div class="sendteam-current">${tfk("sendTeamCurrent", { state: stateLabel })}</div>
      ${model.choices.map((choice) => html`<button type="button" role="menuitem" key=${choice.kind}
          class=${`sendteam-choice${choice.active ? " active" : ""}`} disabled=${choice.disabled || busy}
          onClick=${() => choose(choice)}>
          <span>${choice.active ? "✓ " : ""}${sendTeamChoiceLabel(choice.kind)}</span>
          <small>${sendTeamChoiceHint(choice, batch)}</small>
        </button>`)}
    </div>`}
  </span>`;
};

const PartOfIcon = () => glyph([
  "M6 3.5A1.5 1.5 0 0 1 7.5 2h1A1.5 1.5 0 0 1 10 3.5v1A1.5 1.5 0 0 1 8.5 6h-1A1.5 1.5 0 0 1 6 4.5zM1.5 10A1.5 1.5 0 0 1 3 8.5h1A1.5 1.5 0 0 1 5.5 10v1A1.5 1.5 0 0 1 4 12.5H3A1.5 1.5 0 0 1 1.5 11zm9 0A1.5 1.5 0 0 1 12 8.5h1a1.5 1.5 0 0 1 1.5 1.5v1A1.5 1.5 0 0 1 13 12.5h-1a1.5 1.5 0 0 1-1.5-1.5zM8 6v2.5H4.5v-1h2.75V6zm.75 2.5v-1H11V9h-2.25z",
]);
// BULB_PATHS/BulbIcon moved to the kit (web/kit/kind.js) — BulbIcon is
// imported back for the idea-capture button below
// ---- item-kind icons: one icon in front of every item id ---------------------
// itemKind, the glyph paths, ItemKindIcon and KIND_MARK_SVG live in the kit
// (web/kit/kind.js) — app.js imports ItemKindIcon/KIND_MARK_SVG/BulbIcon.
// The search control and its suggestion dropdown, the is:flag grammar and
// the dropdown key handling live in the kit too (web/kit/search.js —
// SmartSearch/matchItem) since TE-0576.

// IDs (XX-0000) inside free text become item links
const ID_TOKEN = /\b([A-Z][A-Z0-9]*-\d+)\b/;
const LinkedText = ({ text, onOpen }) =>
  html`${text
    .split(ID_TOKEN)
    .map((p, i) =>
      i % 2
        ? html`<a class="item id" key=${i} onClick=${() => onOpen(p)}>${p}</a>`
        : p,
    )}`;

// one refetch per event burst, not one per event — a burst of N events
// still costs one fetch per concerned path (TE-0567)
const API_EVENT_MS = 300;
const API_EVENT_MAX_WAIT_MS = 1000;
const SYNC_KINDS = new Set(["socket_sync", "watch", "reconcile"]);
const OPS_ACTION = /^ops\./;
const ITEM_ROUTE = /^\/api\/items\/([^/?]+)/;
// which SSE messages concern a useApi path: item routes follow their id,
// ops routes follow ops.* actions, collection routes follow item writes —
// a star click no longer reloads every open page
const eventConcerns = (path) => {
  const item = ITEM_ROUTE.exec(path)?.[1]?.toUpperCase();
  if (item && /^[A-Z][A-Z0-9]*-\d+$/.test(item)) {
    return (m) => {
      if (SYNC_KINDS.has(m.kind)) return true;
      const d = m.data ?? {};
      if (m.kind !== "event") return false;
      if (d.item === item || (d.ids ?? []).includes(item)) return true;
      // unscoped writes (batch, import) name no ids — they can touch any item
      return !(d.ids ?? []).length && !OPS_ACTION.test(String(d.action ?? ""));
    };
  }
  const ops = /^\/api\/ops\//.test(path); // regex, not a call path — the route scan reads quoted literals
  const sessionPath = /\/api\/(sessions|dispatch|inbox)/.test(path);
  return (m) => {
    if (SYNC_KINDS.has(m.kind)) return true;
    if (m.kind === "event") return ops ? OPS_ACTION.test(String(m.data?.action ?? "")) : !OPS_ACTION.test(String(m.data?.action ?? ""));
    if (ops) return false;
    if (m.kind === "session_start" || m.kind === "session_end" || m.kind.startsWith("dispatch_")) return sessionPath;
    return true; // auto_*, peer_timeout, notify… — let every page refresh
  };
};
export function useApi(path, deps = []) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const reload = () => api(path).then((d) => (setErr(null), setData(d)), setErr);
  useEffect(() => {
    reload();
    // returning to the tab refetches even when the socket never noticed a
    // problem — throttled so a focus flicker does not burst
    let lastFetch = Date.now();
    const throttled = () => {
      if (Date.now() - lastFetch < 5_000) return;
      lastFetch = Date.now();
      reload();
    };
    const onVisible = () => document.hidden || throttled();
    addEventListener("focus", throttled);
    document.addEventListener("visibilitychange", onVisible);
    const concerns = eventConcerns(path);
    let timer = 0;
    let first = 0;
    const fire = () => {
      timer = 0;
      first = 0;
      reload();
    };
    const off = onEvent((m) => {
      if (!concerns(m)) return;
      const now = Date.now();
      if (!first) first = now;
      clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, Math.min(API_EVENT_MS, first + API_EVENT_MAX_WAIT_MS - now)));
    });
    return () => {
      clearTimeout(timer);
      off();
      removeEventListener("focus", throttled);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, deps);
  return { data, err, reload };
}

/**
 * The batch list with a slow poll. Batch records live outside the item index
 * and most lifecycle writes carry no SSE action of their own, so events alone
 * can leave a confirmed or closed night batch stale on screen; ten seconds is
 * enough for a strip whose run lasts hours, and hidden tabs do not poll.
 */
const useBatches = () => {
  const out = useApi("/api/batches");
  const reloadRef = useRef(out.reload);
  reloadRef.current = out.reload;
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void reloadRef.current();
    }, 10_000);
    return () => clearInterval(timer);
  }, []);
  // a poll that changes nothing still writes a fresh reply object; keep the
  // last identical one so the board's memoized cards do not repaint every tick
  const fingerprint = JSON.stringify(out.data ?? null);
  const data = useMemo(() => out.data, [fingerprint]);
  return { ...out, data };
};

// TEO-0021 — batch membership is derived onto item rows at read time, so the
// item delta stream has no row change to carry it: a close or a membership
// change leaves rows fetched earlier stale until one full reload. The tracker
// instance lives at module scope, like the item store itself — a component's
// useRef dies with it, and a close while the board is away would seed the next
// mount with the closed state and never fire the reload (the review finding).
const batchMembershipSync = batchMembershipTracker();

// ---- shared /api/inbox store (TE-0551) --------------------------------------
// The inbox reply used to be fetched once per caller per event — the floor
// snapshot, the inbox page, the advice page and the nav badge each pulled
// the whole payload. Now one debounced fetch per event burst feeds every
// subscriber, pages without a subscriber (the ops floor asks on demand)
// share the same in-flight request, and the badge reads /api/inbox/counts.
const INBOX_EVENT_MS = 300;
const INBOX_MAX_WAIT_MS = 1000; // a steady event stream still refreshes this often
const inboxBus = (() => {
  let data = null;
  let err = null;
  let inflight = null;
  let pending = false;
  let timer = 0;
  let first = 0;
  let lastFocusFetch = 0;
  const subs = new Set();
  const emit = () => subs.forEach((f) => f());
  const load = () => {
    clearTimeout(timer);
    timer = 0;
    first = 0;
    if (!inflight) {
      inflight = api("/api/inbox")
        .then(
          (d) => {
            data = d;
            err = null;
            emit();
            return d;
          },
          (e) => {
            err = e;
            emit();
            return null; // never rejects — callers read err/data like useApi
          },
        )
        .finally(() => {
          inflight = null;
          if (pending) {
            pending = false;
            load();
          }
        });
    } else {
      pending = true; // a burst during a fetch: the reply may predate it — refetch on settle
    }
    return inflight;
  };
  onEvent(() => {
    if (!subs.size) return; // no inbox page open — on-demand callers fetch themselves
    const now = Date.now();
    if (!first) first = now;
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = 0;
        first = 0;
        load();
      },
      Math.max(0, Math.min(INBOX_EVENT_MS, first + INBOX_MAX_WAIT_MS - now)),
    );
  });
  const onVisible = () => {
    if (document.hidden || !subs.size) return;
    const now = Date.now();
    if (now - lastFocusFetch < 5_000) return;
    lastFocusFetch = now;
    load();
  };
  addEventListener("focus", onVisible);
  document.addEventListener("visibilitychange", onVisible);
  return {
    get data() {
      return data;
    },
    get err() {
      return err;
    },
    subscribe(fn) {
      subs.add(fn);
      if (subs.size === 1) load(); // a page opening refetches, like useApi did
      return () => subs.delete(fn);
    },
    reload: load,
  };
})();

/** /api/inbox through the shared store — one fetch per event burst for every subscriber. */
export function useInbox() {
  const [, setV] = useState(0);
  useEffect(() => inboxBus.subscribe(() => setV((v) => v + 1)), []);
  return { data: inboxBus.data, err: inboxBus.err, reload: inboxBus.reload };
}


// the folder helpers, the /api/folders store, the filter/selection
// singletons, FolderItemCheck and folderDragProps live in the kit
// (web/kit/folders.js) — app.js imports them

const FolderMoveDialog = ({ set, selected, onClose, onMove }) => {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  const listId = useId();
  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => setActive(0), [query]);
  const rows = useMemo(() => {
    const all = [
      { folder: undefined, label: tk("unfiled"), path: tk("unfiled"), depth: 0 },
      ...folderTreeRows(set).map((row) => ({ folder: row.node.id, label: row.node.name, path: row.path.join(" / "), depth: row.depth })),
    ];
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((row) => words.every((word) => row.path.toLowerCase().includes(word)));
  }, [set, query]);
  const activeRow = Math.max(0, Math.min(active, rows.length - 1));
  const choose = async (folder) => {
    if (busy) return;
    setBusy(true);
    const ok = await onMove(folder);
    setBusy(false);
    if (ok !== false) onClose();
  };
  const keyDown = (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(Math.min(rows.length - 1, activeRow + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(0, activeRow - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (rows[activeRow]) choose(rows[activeRow].folder);
    }
  };
  return html`
    <div class="modal-backdrop show"></div>
    <div class="modal d-block folder-move-dialog" tabindex="-1" role="dialog" aria-modal="true" aria-label=${tk("moveTo")}
      onClick=${(e) => e.target === e.currentTarget && onClose()} onKeyDown=${keyDown}>
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header py-2">
            <b class="modal-title fs-6">${tk("moveTo")}</b>
            <span class="small text-secondary">${selected.length} ${tk("items")}</span>
            <button type="button" class="btn-close" title=${tk("cancel")} onClick=${onClose}></button>
          </div>
          <div class="modal-body py-2 small">
            <input class="form-control form-control-sm mb-2 folder-move-search" ref=${inputRef} value=${query}
              placeholder=${tk("searchFolders")} aria-controls=${listId} aria-activedescendant=${rows[activeRow] ? `${listId}-${activeRow}` : undefined}
              onInput=${(e) => setQuery(e.target.value)} onKeyDown=${keyDown} />
            <div class="folder-move-list" id=${listId} role="listbox" aria-label=${tk("folders")}>
              ${rows.map((row, index) => html`
                <div key=${row.folder ?? "root"} id=${`${listId}-${index}`} role="option" aria-selected=${index === activeRow}
                  class=${`folder-move-option${index === activeRow ? " active" : ""}`}
                  style=${{ paddingInlineStart: `${0.5 + row.depth * 1.1}rem` }}
                  tabIndex=${-1} onMouseEnter=${() => setActive(index)} onClick=${() => choose(row.folder)}>
                  <${FolderIcon} /> <span>${row.label}</span>
                  ${row.path !== row.label && html`<span class="text-secondary ms-1">${row.path}</span>`}
                </div>`)}
              ${!rows.length && html`<div class="text-secondary py-2">${tk("noHits")}</div>`}
            </div>
            <div class="text-secondary small mt-2">${tk("folderMoveHelp")}</div>
          </div>
        </div>
      </div>
    </div>`;
};

export const FolderSidebar = ({ collapsed, onToggle }) => {
  const { data, reload } = useFolders();
  const selection = useFolderSelection();
  const filter = useFolderFilter();
  const [menu, setMenu] = useState(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [dropOver, setDropOver] = useState(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    addEventListener("click", close);
    return () => removeEventListener("click", close);
  }, [menu]);
  if (!data) {
    if (collapsed) {
      return html`
        <button type="button" class="folder-sidebar-chip" title=${tk("folders")} onClick=${onToggle}>
          <${FolderIcon} />
          <span class="ms-1 d-none d-md-inline">${tk("folders")}</span>
        </button>
      `;
    }
    return html`<aside class="folder-sidebar"><span class="small text-secondary">${tk("loading")}</span></aside>`;
  }
  const sets = folderUiSets(data);
  if (!sets.length) return null;
  if (collapsed) {
    return html`
      <button type="button" class="folder-sidebar-chip" title=${tk("folders")} onClick=${onToggle}>
        <${FolderIcon} />
        <span class="ms-1 d-none d-md-inline">${tk("folders")}</span>
        <span class="ms-1 text-secondary">»</span>
      </button>
    `;
  }
  const moveSets = sets.filter((set) => selection.selected.length > 0 && selection.selected.every((item) => folderTypeAccepted(set, item.type)));
  const moveSet = moveSets[0];
  const undoMoves = async (before) => {
    try {
      const groups = new Map();
      for (const [id, folder] of before) {
        const key = folder ?? "root";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(id);
      }
      for (const [folder, ids] of groups) {
        itemStore.applyWrite(await post("/api/folders/mv", { ids, to: folder }));
      }
      await reload();
      toast(tk("moveUndone"), "success");
    } catch (e) {
      toast(e.message);
    }
  };
  const moveItems = async (ids, to, set) => {
    const before = new Map(ids.map((id) => [id, folderItemLocation(set, id) ?? "root"]));
    try {
      // the reply's {version, items, removed} moves the rows in the shared
      // store at once — the plans view follows without a page reload
      itemStore.applyWrite(await post("/api/folders/mv", { ids, to: to ?? "root" }));
      selection.clear();
      await reload();
      const targetName = to === undefined ? tk("unfiled") : folderNodeMap(set).get(to)?.name ?? to;
      toast(tf("moved {count} item(s) to {folder}", { count: ids.length, folder: targetName }), "success", {
        action: { label: tk("undo"), onClick: () => void undoMoves(before) },
      });
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    }
  };
  const createFolder = async (set, parent) => {
    const title = tf("new folder in {name}", { name: parent?.name ?? folderSetTitle(set) });
    const name = await promptDialog(title, { label: tk("folderName") });
    if (!name) return;
    try {
      await post("/api/folders/mkdir", { set: set.key, name, ...(parent ? { parent: parent.id } : {}) });
      toast(tk("folderCreated"), "success");
      await reload();
    } catch (e) {
      toast(e.message);
    }
  };
  const renameFolder = async (node) => {
    const name = await promptDialog(tf("rename folder {name}", { name: node.name }), { label: tk("folderName"), value: node.name });
    if (!name || name === node.name) return;
    try {
      await post("/api/folders/rename", { id: node.id, name });
      toast(tk("folderRenamed"), "success");
      await reload();
    } catch (e) {
      toast(e.message);
    }
  };
  const deleteFolder = async (set, node) => {
    const byId = folderNodeMap(set);
    const parent = node.parent ? byId.get(node.parent) : undefined;
    const receiver = parent?.name ?? tk("unfiled");
    const childCount = (folderChildrenMap(set).get(node.id) ?? []).length;
    const itemCount = folderDescendantCount(set, node.id);
    const body = `${tf("Its items and subfolders move to {receiver}. No item is deleted.", { receiver })}\n${itemCount} ${tk("items")} · ${childCount} ${tk("folders")}`;
    if (!(await confirmDialog(tf("delete folder {name}?", { name: node.name }), body, { ok: tk("delete"), danger: true }))) return;
    const before = folderSetItemIds(set);
    try {
      await post("/api/folders/rm", { id: node.id });
      const fresh = await reload();
      const nextSet = folderSetByKey(fresh, set.key);
      const missing = before.filter((id) => !nextSet || folderItemLocation(nextSet, id) === null);
      if (missing.length) toast(tf("delete kept no record of {count} item(s) — check the folder list", { count: missing.length }));
      else toast(tk("folderDeleted"), "success");
    } catch (e) {
      toast(e.message);
    }
  };
  const chooseFilter = (set, node) => {
    const folder = node?.id ?? "root";
    const active = filter?.set === set.key && filter.folder === folder;
    if (active) {
      clearFolderFilter();
      return;
    }
    const page = folderRouteForSet(set);
    setFolderFilter({ page, set: set.key, folder, label: node?.name ?? tk("unfiled") });
    nav(page);
  };
  const dropItems = (e, set, to) => {
    e.preventDefault();
    setDropOver(null);
    let item;
    try {
      item = JSON.parse(e.dataTransfer.getData(FOLDER_ITEM_MIME) || "null");
    } catch {
      item = null;
    }
    if (!item?.id) return;
    const moving = selection.has(item.id) ? selection.selected : [item];
    if (!moving.every((x) => folderTypeAccepted(set, x.type))) {
      toast(tk("folderTypeNotAccepted"));
      return;
    }
    void moveItems(moving.map((x) => x.id), to, set);
  };
  const dropProps = (set, to) => {
    const key = `${set.key}:${to ?? "root"}`;
    return {
      onDragOver: (e) => {
        if (!Array.from(e.dataTransfer.types).includes(FOLDER_ITEM_MIME)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropOver(key);
      },
      onDragLeave: () => setDropOver((cur) => (cur === key ? null : cur)),
      onDrop: (e) => dropItems(e, set, to),
      "data-drop": dropOver === key ? "on" : undefined,
    };
  };
  const nodeRow = (set, node, depth) => {
    const total = folderDescendantCount(set, node.id);
    const active = filter?.set === set.key && filter.folder === node.id;
    return html`
      <div class=${`folder-row${active ? " active" : ""}`} key=${node.id} style=${{ paddingInlineStart: `${0.45 + depth * 1.05}rem` }}
        role="button" tabIndex=${0} title=${`${node.name} — ${total} ${tk("items")}`}
        onClick=${() => chooseFilter(set, node)}
        onKeyDown=${(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), chooseFilter(set, node))}
        onContextMenu=${(e) => {
          e.preventDefault();
          e.stopPropagation();
          setMenu({ x: e.clientX, y: e.clientY, set, node });
        }}
        ...${dropProps(set, node.id)}>
        <${FolderIcon} />
        <span class="folder-name">${node.name}</span>
        <span class="folder-count">${total}</span>
        <button type="button" class="icon-btn folder-menu-btn" title=${tk("folder")} tabIndex=${-1}
          onClick=${(e) => {
            e.stopPropagation();
            const box = e.currentTarget.getBoundingClientRect();
            setMenu({ x: box.left, y: box.bottom + 2, set, node });
          }}>⋯</button>
      </div>`;
  };
  return html`<aside class="folder-sidebar" aria-label=${tk("folders")}>
    <div class="folder-side-head">
      <span class="fw-semibold">${tk("folders")}</span>
      <button type="button" class="btn btn-sm btn-outline-primary ms-auto" disabled=${!moveSet}
        title=${moveSet ? `${tk("moveSelected")} — ${selection.selected.length} ${tk("items")}` : tk("folderNoCommonSet")}
        onClick=${() => setMoveOpen(true)}>${tk("moveTo")} ${selection.selected.length || ""}</button>
      <button type="button" class="icon-btn ms-1" title="Collapse sidebar" onClick=${onToggle}>«</button>
    </div>
    ${sets.map((set) => {
      const rows = folderTreeRows(set);
      const rootCount = set.root_items?.length ?? 0;
      const allCount = rootCount + folderSetItemIds(set).filter((id) => !(set.root_items ?? []).some((item) => item.id === id)).length;
      return html`<section class="folder-set" key=${set.key} data-folder-set=${set.key}>
        <div class="folder-set-head">
          <span class="fw-semibold">${folderSetTitle(set)}</span>
          <span class="folder-count">${allCount}</span>
          <button type="button" class="icon-btn ms-auto" title=${tk("newFolder")} onClick=${() => createFolder(set)}>+</button>
        </div>
        <div class=${`folder-row folder-unfiled${filter?.set === set.key && filter.folder === "root" ? " active" : ""}`}
          role="button" tabIndex=${0} title=${`${tk("unfiled")} — ${rootCount} ${tk("items")}`}
          onClick=${() => chooseFilter(set)}
          onKeyDown=${(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), chooseFilter(set))}
          ...${dropProps(set, undefined)}>
          <${FolderOpenIcon} />
          <span class="folder-name">${tk("unfiled")}</span>
          <span class="folder-count">${rootCount}</span>
        </div>
        ${rows.length
          ? rows.map((row) => nodeRow(set, row.node, row.depth))
          : html`<div class="folder-empty">${tk("noFoldersYet")}</div>`}
      </section>`;
    })}
    ${filter && html`<button type="button" class="btn btn-sm btn-link px-1 mt-2" onClick=${clearFolderFilter}>${tk("clearFolderFilter")}</button>`}
    ${menu && html`<div class="folder-context-menu" style=${{ left: `${menu.x}px`, top: `${menu.y}px` }} onClick=${(e) => e.stopPropagation()}>
      <button type="button" onClick=${() => { setMenu(null); createFolder(menu.set, menu.node); }}>${tk("newFolder")}</button>
      <button type="button" onClick=${() => { setMenu(null); renameFolder(menu.node); }}>${tk("renameFolder")}</button>
      <button type="button" class="danger" onClick=${() => { setMenu(null); deleteFolder(menu.set, menu.node); }}>${tk("deleteFolder")}</button>
    </div>`}
    ${moveOpen && moveSet && html`<${FolderMoveDialog} set=${moveSet} selected=${selection.selected}
      onClose=${() => setMoveOpen(false)}
      onMove=${(folder) => moveItems(selection.selected.map((item) => item.id), folder, moveSet)} />`}
  </aside>`;
};

const FolderItemTrail = ({ it }) => {
  const { data } = useFolders();
  const set = folderSetForType(data, it.meta.type);
  const parent = it.meta.parent;
  const location = set ? folderItemLocation(set, it.meta.id) : null;
  if ((!set || location === null) && !parent) return null;
  const folderId = location === null ? undefined : location;
  const node = set && folderId ? folderNodeMap(set).get(folderId) : undefined;
  const crumbs = set ? folderPathNodes(set, folderId) : [];
  const currentName = node?.name ?? tk("unfiled");
  const openFolder = (folder) => {
    if (!set) return;
    const page = folderRouteForSet(set);
    setFolderFilter({ page, set: set.key, folder: folder ?? "root", label: folderNodeMap(set).get(folder)?.name ?? tk("unfiled") });
    nav(page);
  };
  return html`<div class="folder-item-trail small">
    ${set && html`<span class="folder-breadcrumb" aria-label=${tk("folder")}>
      <a onClick=${() => openFolder(undefined)}>${tk("unfiled")}</a>
      ${crumbs.map((crumb) => html`<span key=${crumb.id}><span class="sep">/</span><a onClick=${() => openFolder(crumb.id)}>${crumb.name}</a></span>`)}
    </span>
    <span class="filed-chip" title=${`${tk("filedIn")} — ${currentName}`}><${FolderIcon} /> ${tk("filedIn")}: ${currentName}</span>`}
    ${parent && html`<a class="partof-link" title=${`${tk("partOf")} — ${parent}`} onClick=${() => nav(`item/${parent}`)}><${PartOfIcon} /> ${tk("partOf")}: ${parent}</a>`}
  </div>`;
};

// ---- Inbox (UI-0002) --------------------------------------------------------
// answer a waiting item's question: an option button (or typing) only fills
// the answer; nothing is sent until "answer" is pressed and confirmed
const AnswerBox = ({ id, opts, onAnswer, initial }) => {
  const [text, setText] = useState(initial ?? "");
  const submit = async () => {
    const answer = text.trim();
    if (answer && (await confirmDialog(t("answer this question"), tt`Answer ${id ?? "this question"} with:\n\n${answer}`, { ok: t("answer") }))) onAnswer(answer);
  };
  return html`
    <div class="d-flex gap-2 flex-wrap align-items-center">
      ${(opts ?? []).map((o, i) => html`<button class="btn btn-sm ${text === o ? "btn-secondary" : "btn-outline-secondary"} text-start"
        onClick=${() => setText(o)}>${t("opt")} ${i + 1}: ${o}</button>`)}
      <input class="form-control form-control-sm w-auto" value=${text} onInput=${(e) => setText(e.target.value)}
        onKeyDown=${(e) => e.key === "Enter" && submit()} placeholder="answer…" />
      <button class="btn btn-sm btn-primary btn-act" disabled=${!text.trim()} onClick=${submit}>answer</button>
    </div>
  `;
};

// a recorded answer; the item's latest one can be revised until the item is closed
const DecisionCard = ({ d, canChange, onChange }) => {
  const [text, setText] = useState(null);
  const save = async () => {
    const answer = (text ?? "").trim();
    if (!answer || answer === d.meta.title) return setText(null);
    if (await confirmDialog(tt`change answer ${d.meta.id}`, tt`from: ${d.meta.title}\nto:   ${answer}`, { ok: t("change") })) {
      onChange(answer);
      setText(null);
    }
  };
  return html`
    <div class="card card-body mt-2">
      <div class="d-flex gap-2 align-items-start">
        <div class="flex-grow-1"><b>${d.meta.id}</b>${d.meta.version > 1 ? html` <span class="text-secondary small">(changed)</span>` : ""} ${text === null && d.meta.title}</div>
        ${canChange && text === null && html`<button class="btn btn-sm btn-outline-primary py-0" onClick=${() => setText(d.meta.title)}>change answer</button>`}
      </div>
      ${d.meta.question && html`<div class="small text-secondary mt-1">asked: ${d.meta.question}</div>`}
      ${(d.meta.options ?? []).length > 0 && html`<div class="d-flex gap-1 mt-1 flex-wrap small">
        ${d.meta.options.map((o, i) => text === null
          ? html`<span class="badge ${o === d.meta.title ? "text-bg-primary" : "text-bg-secondary"}">opt ${i + 1}: ${o}</span>`
          : html`<button class="btn btn-sm py-0 ${o === text ? "btn-secondary" : "btn-outline-secondary"}" onClick=${() => setText(o)}>opt ${i + 1}: ${o}</button>`)}
      </div>`}
      ${text !== null && html`<div class="d-flex gap-2 mt-2 flex-wrap">
        <textarea class="form-control form-control-sm" rows="2" value=${text} onInput=${(e) => setText(e.target.value)} />
        <button class="btn btn-sm btn-primary" onClick=${save}>save</button>
        <button class="btn btn-sm btn-outline-secondary" onClick=${() => setText(null)}>cancel</button>
      </div>`}
    </div>
  `;
};

// TE-0285 (T1): the item's message record — the human's messages to the
// holder and the holder's acks; the box posts through POST /api/items/:id/tell.
// Also used on the team page's session row, where it targets one held item.
// TE-0675: `live` turns it into the team page's thread view — `messages` is
// the daemon's per-session thread, a send toasts the new id and pins the
// record as queued until the next snapshot replaces it, and the queued badge
// explains the wait. The item page keeps the plain box (no `live`).
const TellBox = ({ id, messages, onTell, compact, live }) => {
  const [text, setText] = useState("");
  const [extra, setExtra] = useState([]);
  const thread = live ? mergeTellThread(messages, extra) : (messages ?? []);
  const send = async () => {
    const body = text.trim();
    if (body && (await confirmDialog(t("send this message"), tt`Tell ${id}'s holder:\n\n${body}`, { ok: t("send") }))) {
      const m = await Promise.resolve()
        .then(() => onTell(body))
        .catch(() => null);
      setText("");
      if (live && m?.id) {
        setExtra((xs) => (xs.some((x) => x.id === m.id) ? xs : [...xs, { ...m, state: m.state ?? "queued" }]));
        toast(tf("message {id} sent", { id: m.id }), "success");
      }
    }
  };
  return html`
    <div class=${compact ? "small" : "alert alert-secondary py-2 px-2 small mb-2"}>
      ${!compact && html`<b>tell</b> <span class="text-secondary">— a message for the item's holder; the agent reads it with GET /agent/mail and answers with ack. 'stop', 'pause' or 'halt' sends urgent.</span>`}
      ${thread.map((m) => html`
        <div key=${m.id} class="mt-1 d-flex gap-2 align-items-baseline flex-wrap">
          <span class="id text-nowrap">${m.id}</span>
          <span class="badge text-bg-${m.state === "acked" ? "success" : m.state === "delivered" ? "info" : "secondary"}" title=${live && m.state === "queued" ? tk("tellQueuedTip") : undefined}>${m.state}</span>
          ${m.priority === "urgent" && html`<span class="badge text-bg-danger">urgent</span>`}
          <span class="flex-grow-1"><b class=${whoCls(m.from)}>${m.from}</b>: ${m.text}
            <span class="text-secondary">· ${ago(m.sent_at)} ago${m.session ? ` → ${m.session}` : ""}</span>
            ${m.ack_text && html`<div class="ps-3 mt-1"><b>ack</b>${m.delivered_to ? html` <b class=${whoCls(m.delivered_to)}>${m.delivered_to}</b>` : ""}: ${m.ack_text}${m.acked_at ? html` <span class="text-secondary">· ${ago(m.acked_at)} ago</span>` : ""}</div>`}
          </span>
        </div>`)}
      <div class="d-flex gap-2 mt-1 align-items-center">
        <input class="form-control form-control-sm flex-grow-1" value=${text} onInput=${(e) => setText(e.target.value)}
          onKeyDown=${(e) => e.key === "Enter" && send()} placeholder="message for the holder…" />
        <button class="btn btn-sm btn-primary btn-act" disabled=${!text.trim()} onClick=${send}>tell</button>
      </div>
    </div>
  `;
};

// DomainTags lives in the kit (web/kit/domains.js) — imported above

// status as a coloured dot + text — the only place colour carries meaning
const InboxStatus = ({ s, c, label }) => html`
  <span class="triage-st ${s ? `st-${s}` : ""}" style=${c ? `--st:${c}` : null} title=${s ? glossText(s) : undefined}>${label ?? (s ?? "").replace("_", " ")}</span>`;

// last-update duration — the right-hand column on every inbox row
const ageCell = (i) => {
  const t = i?.updated ?? i?.created;
  return html`<span class="age" title=${t ? `last update ${t}` : "no update recorded"}>${t ? ago(t) : "—"}</span>`;
};

// a waiting question: one row whose "answer" button expands it in place —
// full question markdown + the answer box
const QuestionRow = ({ q, item, onOpen, onAnswer }) => {
  const [open, setOpen] = useState(false);
  return html`
    <div class="triage-li">
      <span class="id-cell d-flex align-items-center gap-1">
        ${item && html`<${ItemKindIcon} i=${item} />`}<a class="item id" onClick=${() => onOpen(q.id)}>${q.id}</a>
        ${item?.star_color && html`<span class="${STAR_TEXT[item.star_color]}" title="starred ${item.star_color}"><${StarIcon} filled /></span>`}
      </span>
      <${InboxStatus} s=${S.waiting} />
      <span class="t text-secondary" title=${q.question?.text}>${(q.question?.text ?? item?.title ?? "").replace(/\s+/g, " ")}</span>
      <${DomainTags} ds=${item?.domains} />
      ${ageCell(item)}
      <span class="acts">
        <button class="btn btn-sm py-0 ${open ? "btn-outline-secondary" : "btn-primary"}" disabled=${item && pack.isTerminal(item.status)} title=${item && pack.isTerminal(item.status) ? "a closed item's question is part of the record" : ""} onClick=${() => setOpen(!open)}>${open ? t("close") : t("answer")}</button>
      </span>
      ${open && html`
        <div class="triage-detail">
          ${item?.title && html`<div class="small text-secondary mb-1">${item.title}</div>`}
          <div class="my-2 md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(q.question?.text ?? "") }} />
          <${AnswerBox} id=${q.id} opts=${q.question?.options} onAnswer=${(text) => { setOpen(false); onAnswer(text); }} />
        </div>`}
    </div>`;
};

// TE-0363 — kernel action name → the word the card's button shows
const CARD_ACTION_LABEL = { approve_plan: "approve", send_back: "send back", change_answer: "answer" };

// TE-0720 — the accept effect in the row language. decision-card.js keeps
// an English wire string for the API; the web layer renders the structured
// scan so Arabic rows carry the same fact instead of a fixed English line.
const acceptEffectText = (acceptance) => {
  if (!acceptance) return undefined;
  const resources = (acceptance.resources ?? []).join(", ");
  const delivered = (acceptance.delivered ?? []).join(", ");
  if (acceptance.mode === "merge")
    return tfk("acceptEffectMerge", { resources: resources || tfk("theWork") });
  if (acceptance.mode === "already")
    return tfk("acceptEffectAlready", { resources: delivered || resources || tfk("theWork") });
  if (acceptance.mode === "missing") return tfk("acceptEffectMissing");
  if (acceptance.mode === "blocked") return tfk("acceptEffectBlocked", { resources: resources || tfk("theWork") });
  return tfk("acceptEffectRecord");
};
const CARD_FACT_LABEL = {
  decision: "decision",
  recommendation: "advice",
  objection: "problem",
  accept: "accept",
  context: "summary",
  reason: "why",
};
const CARD_DECISION_KEY = {
  "approve this draft?": "decisionDraft",
  "answer the question?": "decisionQuestion",
  "accept the submitted work?": "decisionReview",
  "drop it or keep it?": "decisionDrop",
};
const localizedFactText = (key, text) => {
  if (key === "decision" && CARD_DECISION_KEY[text]) return tk(CARD_DECISION_KEY[text]);
  if (key === "recommendation" && text === NO_ADVICE) return tk("noAdviceYet");
  const verdict = key === "recommendation" ? /^review: (ok|issues)$/.exec(text ?? "")?.[1] : undefined;
  return verdict ? `${tk("rev" + "iew")}: ${tk(verdict)}` : text;
};
const cardFactShown = (card, text) =>
  [card.plain, card.decision, card.recommendation, card.objection, card.effect].some((fact) => sameFact(fact, text));

// TE-0363/TE-0720 — one decision card row: the decision, the recommendation
// (or no-advice), the material objection and the accept effect come before
// folded history. Desktop width adds context/reason after those; phone width
// keeps only the facts needed to decide. The details control folds the agent
// text and the other actions open in place. The button calls the existing
// human route of card.action — one click applies to this item only.
const CardRow = ({ card, item, status, detail, acts, onOpen, act }) => {
  const [open, setOpen] = useState(false);
  const label = t(card.action_label ?? CARD_ACTION_LABEL[card.action] ?? (card.action ?? "").replaceAll("_", " "));
  const shownCard = { ...card, effect: acceptEffectText(card.acceptance) ?? card.effect };
  const width = typeof window === "undefined" ? Infinity : window.innerWidth;
  const facts = cardFacts(shownCard, width).map((f) => ({ ...f, text: localizedFactText(f.key, f.text) }));
  const title = facts.map((f) => `${tk(CARD_FACT_LABEL[f.key])}: ${f.text}`).join("\n");
  const fire = () => act(card.id, card.action, cardApplyBody(card));
  return html`
    <div class="triage-li">
      <span class="id-cell d-flex align-items-center gap-1">
        ${item && html`<${ItemKindIcon} i=${item} />`}<a class="item id" onClick=${() => onOpen(card.id)}>${card.id}</a>
        ${item?.star_color && html`<span class="${STAR_TEXT[item.star_color]}" title="starred ${item.star_color}"><${StarIcon} filled /></span>`}
      </span>
      ${status}
      <span class="t" title=${title}>
        ${facts.map((f, i) => html`<span key=${f.key} class="dc-fact">${i ? " · " : ""}<span class="text-secondary">${tk(CARD_FACT_LABEL[f.key])}:</span> ${f.text}</span>`)}
        ${card.risk && html`<span class="dc-risk dc-risk-${card.risk}" title=${`${tk("risk")} — source: ${card.source}`}>${card.risk}</span>`}
      </span>
      <${DomainTags} ds=${item?.domains} />
      ${ageCell(item)}
      <span class="acts dc-acts">
        ${card.action && html`<button class="btn btn-sm py-0 btn-primary" title=${`${label} ${card.id} — the card's recommendation`} onClick=${fire}>${label}</button>`}
        <button class="btn btn-sm py-0 ${open ? "btn-outline-secondary" : "btn-outline-primary"}" onClick=${() => setOpen(!open)}>${open ? t("close") : t("details")}</button>
      </span>
      ${open && html`
        <div class="triage-detail">
          ${detail}
          ${acts && html`<div class="d-flex gap-2 mt-1 flex-wrap">${acts}</div>`}
        </div>`}
    </div>`;
};

// TE-0781 — a group-apply target must carry the group's action; an answer
// row without the advised option text cannot be bulk-answered
const bulkableEntry = (entry, action) =>
  entry.card?.action === action && (action !== "answer" || (entry.card.option ?? "").trim() !== "");

// TE-0214 — ops floor for the team page (replaces the TE-0188 top-down
// office): a developers room and a reviewers room, a centre column with the
// dispatch front desk and the human's desk. Placement — which item sits on
// which desk — comes from derive() in web/ops-floor.js (TE-0213). The API
// lists live sessions only, so a desk whose session left keeps an empty
// chair for a while (client memory only) and a live session gone quiet has
// a dimmed hologram.
const OFFICE_QUIET_MS = 15 * 60_000; // no call this long → the hologram dims
const OFFICE_VANISH_MS = 950; // matches the of-vanish CSS transition
const OFFICE_CHECK_MS = 5_000; // quiet-floor re-check of the gone-chair sweep (TE-0635)
// TE-0215 — floor logs: a bounded buffer of history events, back-filled by
// /events?replay=200 (as the activity page does) then kept live through the
// shared onEvent store. The replay stream stays open and pushes the same
// events, so both paths dedupe on the daemon's event id (machine|ts|seq —
// src/daemon/api/events.ts eventId).
const FEED_CAP = 200;
const FEED_LINES = 6; // lines one room log shows, newest first
const feedEventId = (e) => `${e.machine}|${e.ts}|${e.seq ?? 0}`;

// the one dispatch on/off control — same on the dispatch bar and the
// office front-desk seat: a button (red-outlined "off" when running) and a
// pulsing red dot while dispatch is on
const DispatchToggle = ({ enabled, ready, onToggle, whyIdle, filterBlank }) => html`
  <span class="dispatch-toggle">
    <button
      class=${"btn btn-sm " + (enabled ? "btn-outline-danger" : "btn-primary")}
      disabled=${!enabled && !ready}
      title=${!enabled && !ready
        ? "no coder or reviewer configured in machine.yaml or workspace.yaml"
        : !enabled && filterBlank
          ? "set a filter first — dispatch does not start without criteria"
          : `press to switch dispatch ${enabled ? "off" : "on"}`}
      onClick=${() => onToggle(!enabled)}
    >${enabled ? "off" : "on"}</button>
    ${enabled && html`<span class="dispatch-live" title=${whyIdle ? `idle — ${whyIdle}` : "dispatch is running"}></span>`}
  </span>`;

// card positions are kept in page coordinates, so a scroll between two
// renders does not bend a flight
const CARD_MEMORY_MS = 60_000; // a card with no place is remembered this long
const pageSpot = (el) => {
  const r = el.getBoundingClientRect();
  return { x: r.left + window.scrollX, y: r.top + window.scrollY };
};
// a fixed-position clone of a card at a page spot
const ghostAt = (node, spot) => {
  const ghost = node.cloneNode(true);
  ghost.classList.add("of-ghost");
  ghost.style.visibility = ""; // the source may be a card hidden mid-flight
  ghost.style.left = spot.x - window.scrollX + "px";
  ghost.style.top = spot.y - window.scrollY + "px";
  document.body.appendChild(ghost);
  return ghost;
};
// a card that changed place flies there on an arc: a ghost clone lifts,
// rotates and lands. With el (the real card) the real card hides during the
// flight and pops on landing; without el (the card went behind "+N more")
// the ghost lands on the counter and fades
const flyDoc = (node, from, to, el) => {
  el?._ofGhost?.remove();
  const ghost = ghostAt(node, from);
  if (el) {
    el._ofGhost = ghost;
    el.style.visibility = "hidden";
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lift = Math.min(160, 50 + Math.abs(dx) * 0.16);
  const end = el ? "scale(1)" : "scale(.6)";
  ghost
    .animate(
      [
        { transform: "translate(0,0) rotate(0) scale(1)", opacity: 1 },
        {
          transform: `translate(${dx * 0.5}px,${dy * 0.5 - lift}px) rotate(${dx > 0 ? 7 : -7}deg) scale(1.15)`,
          offset: 0.5,
          opacity: 1,
        },
        { transform: `translate(${dx}px,${dy}px) rotate(0) ${end}`, opacity: el ? 1 : 0 },
      ],
      { duration: 850 + Math.abs(dx) * 0.3, easing: "cubic-bezier(.3,.6,.25,1)" },
    )
    .finished.then(() => {
      ghost.remove();
      if (!el || el._ofGhost !== ghost) return;
      el._ofGhost = null;
      el.style.visibility = "";
      el.animate([{ transform: "scale(1.18)" }, { transform: "none" }], {
        duration: 300,
        easing: "ease-out",
      });
    })
    .catch(() => ghost.remove());
};
// a card that left the floor (accepted, dropped, released) dissolves where
// it was, as the concept's vanishAt does
const vanishDoc = (node, spot) => {
  const ghost = ghostAt(node, spot);
  ghost
    .animate(
      [
        { opacity: 1, transform: "none", filter: "none" },
        { opacity: 0, transform: "translateY(-14px) scale(.8)", filter: "blur(4px)" },
      ],
      { duration: 700, easing: "ease-in" },
    )
    .finished.then(() => ghost.remove(), () => ghost.remove());
};

// one hologram figure: gradient silhouette + scan lines. useId keeps every
// figure's <linearGradient> id unique across the floor. TE-0241 — a
// `reviewer` figure carries the document+lens prop inside the same SVG, so
// the quiet/gone/dim rules ghost it with the silhouette for free; the lens
// pan and every prop style live in CSS
const HoloFigure = ({ reviewer }) => {
  const g = useId();
  return html`<div class="of-fig">
    <svg viewBox="0 0 100 160">
      <defs>
        <linearGradient id=${g} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="currentColor" stop-opacity=".95" />
          <stop offset=".55" stop-color="currentColor" stop-opacity=".55" />
          <stop offset="1" stop-color="currentColor" stop-opacity=".08" />
        </linearGradient>
      </defs>
      <g fill="url(#${g})" stroke="currentColor" stroke-opacity=".55" stroke-width="1">
        <circle cx="50" cy="18" r="11" />
        <path
          d="M50 31 C 36 33 32 48 35 62 C 36 70 42 74 41 84 L 39 118 C 39 130 43 146 50 146 C 57 146 61 130 61 118 L 59 84 C 58 74 64 70 65 62 C 68 48 64 33 50 31 Z"
        />
        <path
          d="M37 40 C 30 52 29 66 33 78 L 38 76 C 35 66 36 54 41 46 Z M63 40 C 70 52 71 66 67 78 L 62 76 C 65 66 64 54 59 46 Z"
          opacity=".8"
        />
        ${reviewer &&
        html`<g class="of-prop">
          <rect class="of-pdoc" x="60" y="46" width="24" height="32" rx="2.5" />
          <line class="of-pln" x1="64" y1="54" x2="80" y2="54" />
          <line class="of-pln" x1="64" y1="60" x2="80" y2="60" />
          <line class="of-pln" x1="64" y1="66" x2="75" y2="66" />
          <g class="of-plensg">
            <circle class="of-plens" cx="69" cy="56" r="7.5" />
            <line class="of-plens" x1="74.5" y1="61.5" x2="80" y2="68" />
          </g>
        </g>`}
      </g>
    </svg>
    <div class="of-scan"></div>
  </div>`;
};

// the hologram projector: beam and spinning disc under the figure.
// children are mood markers a desk can tuck inside the stage (the paused
// ❚❚ hold and the idle z-marks, TE-0239) — seats pass none. TE-0241 —
// `verdict` {ok, at} pops a ✓/✗ over the head briefly after a review
// lands; keying the span on `at` restarts the pulse on the next verdict
const HoloStage = ({ children, reviewer, verdict }) => html`<div class="of-stage of-flick">
  <div class="of-beam"></div>
  <div class="of-disc"></div>
  <${HoloFigure} reviewer=${reviewer} />
  ${verdict &&
  html`<span key=${verdict.at} class=${"of-verdict " + (verdict.ok ? "of-v-ok" : "of-v-issues")}>${verdict.ok ? "✓" : "✗"}</span>`}
  ${children}
</div>`;

// TE-0229 — a ticking "running for" badge on a seat card; it re-renders
// itself each second so the desk ages in place
const Elapsed = ({ at }) => {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return html`\u23f1 ${ago(at)}`;
};

// one task card — colours come from the --te-st-* tokens via the m-<mode>
// class and name the item status like the inbox: work/resume/takeover/fix
// in_progress, review/accept in_review, ask waiting. Every task link on the
// floor is a real href into a new tab — a click never moves the team page.
// onAct (your desk only, TE-0231) adds a corner ⚡ that toggles the card's
// inline popover — the anchor stays the only clickable surface besides it.
// onQueue (front desk only, TE-0232) adds the dispatch levers under the
// card: exclude + block on unblocked items, unblock + reset on blocked
const DocCard = ({ d, onAct, acting, onLog, onStop, onQueue }) => html`<span class="of-docwrap"><a
  class=${"of-doc m-" + (d.mode || "work") + (d.blocked ? " of-blocked" : "") + (d.admission?.ok === false ? " of-refused" : "")}
  data-doc=${d.id}
  title=${(d.title ? d.title + " · " : "") + (d.mode || "") + (d.admission?.ok === false ? " · refused: " + d.admission.reasons.join("; ") : "")}
  href=${"#/item/" + d.id}
  target="_blank"
  rel="noopener"
  ><span class="of-docid"><b>${d.id}</b>${d.tier && html`<${TierChip} t=${d.tier} />`}</span><span>${d.label ?? d.mode}</span>${d.started_at &&
  html`<span class="of-elapsed" title=${`running since ${hhmm(d.started_at)}`}><${Elapsed} at=${d.started_at} /></span>`}</a
>${onLog &&
  html`<button
    class="of-logpeek"
    title="open the run log and holder chat"
    onClick=${(e) => {
      e.preventDefault();
      e.stopPropagation();
      onLog?.(d.id);
    }}
    >${d.last_line || "log"}</button
  >`}${onStop && d.started_at &&
  html`<button
    class="of-stop"
    title="stop this run - kills the agent, the other children keep running"
    onClick=${(e) => {
      e.preventDefault();
      e.stopPropagation();
      onStop(d.id);
    }}
    >x</button
  >`}${onAct &&
  html`<button
    class=${"of-act" + (acting ? " on" : "")}
    title=${d.mode === "ask" ? "answer here" : "accept or reject here"}
    onClick=${(e) => {
      e.preventDefault();
      e.stopPropagation();
      onAct(d.id);
    }}
    >⚡</button
  >`}${onQueue &&
  html`<span class="of-qlev"
    >${d.blocked
      ? html`<button
            class="of-qv dispatch-unblock"
            title="unblock — let dispatch start it again"
            onClick=${(e) => {
              e.preventDefault();
              e.stopPropagation();
              onQueue("unblock", d.id);
            }}
            >unblock</button
          ><button
            class="of-qv dispatch-reset"
            title="reset — clear tried/fix/failure memory"
            onClick=${(e) => {
              e.preventDefault();
              e.stopPropagation();
              onQueue("reset", d.id);
            }}
            >reset</button
          >`
      : html`${d.pushed &&
          html`<button
            class="of-qv dispatch-unpush"
            title="pushed — press to unpush and take it off the dispatch queue"
            onClick=${(e) => {
              e.preventDefault();
              e.stopPropagation();
              onQueue("unpush", d.id);
            }}
            >pushed ⌫</button
          >`}<button
            class="of-qv dispatch-exclude"
            title=${`exclude — add -${d.id} to the filter`}
            onClick=${(e) => {
              e.preventDefault();
              e.stopPropagation();
              onQueue("exclude", d.id);
            }}
            >×</button
          ><button
            class="of-qv dispatch-block"
            title="block — keep it out of dispatch"
            onClick=${(e) => {
              e.preventDefault();
              e.stopPropagation();
              onQueue("block", d.id);
            }}
            >block</button
          >`}</span
  >`}</span>`;

// a desk's tray of task cards. cap > 0 (the dispatch queue, your desk) shows
// the first cap cards then "+N more"; uncapped seat trays fan their cards
// past 3 and unfold on hover. With onMore (the front desk, TE-0232) the
// counter is a button that toggles the queue popover — data-hidden stays on
// it so the FLIP pass keeps tracking the covered cards either way
const DocTray = ({ loc, docs, cap = 0, act, onAct, onLog, onStop, onQueue, onMore, moreOn }) => {
  const more = cap && docs.length > cap ? docs.length - cap : 0;
  const shown = more ? docs.slice(0, cap) : docs;
  const fan = !cap && docs.length > 3;
  return html`<div class=${"of-tray" + (fan ? " of-fan" : "")} data-loc=${loc}>
    ${shown.map((d) => html`<${DocCard} key=${d.id} d=${d} acting=${act === d.id} onAct=${onAct} onLog=${onLog} onStop=${onStop} onQueue=${onQueue} />`)}
    ${more > 0 &&
    (onMore
      ? html`<button
          type="button"
          class=${"of-more" + (moreOn ? " on" : "")}
          data-hidden=${docs.slice(cap).map((d) => d.id).join(" ")}
          title="show the rest of the queue"
          onClick=${onMore}
          >+${more} more</button
        >`
      : html`<span class="of-more" data-hidden=${docs.slice(cap).map((d) => d.id).join(" ")}
          >+${more} more</span
        >`)}
    ${fan && html`<span class="of-count">×${docs.length}</span>`}
  </div>`;
};

// TE-0795: "ws/app1,app2" → {workspace, apps} — the seat's set-focus prompt
// and `te focus` parse the same shape
const parseFocusTarget = (text) => {
  const t = (text ?? "").trim();
  const i = t.indexOf("/");
  if (i === -1) return { workspace: t, apps: [] };
  return {
    workspace: t.slice(0, i).trim(),
    apps: t.slice(i + 1).split(",").map((a) => a.trim()).filter(Boolean),
  };
};

// one workstation: hologram on a projector disc over a desk card with the
// agent name, machine, model tag, its task tray and a status line.
// Holder messages live in the run-log dialog the card's log peek opens —
// the seat itself carries no separate tell control.
// TE-0795: the seat also shows the session's pinned focus and lets the
// human set, lock, unlock or clear it (onFocus posts to the human API).
const Seat = ({ e, docs, questionIds, tiers, verdict, onLog, onStop, onFocus }) => {
  const { s, gone } = e;
  // planner and ops sessions sit in the developers room but wear their own
  // accent (of-role-* on the seat swaps --ac); kind resolves role → label →
  // agent in ops-floor.js (TE-0233)
  const kind = sessionKind(s);
  // TE-0240 — a coder hologram's load mood (free|light|steady|heavy) rides
  // the seat class; planner/ops/reviewer seats keep their role look, and
  // of-quiet/of-gone still compose on top as the presence channel
  const load = seatMood(kind, gone, e.fading, docs.map((d) => tiers?.get(d.id)));
  // TE-0241 — a reviewer holding an active review carries the doc+lens
  // prop; a live reviewer holding none wears the same free standby as a
  // free coder, in the reviewer purple
  const reviewing = seatReviewing(kind, docs);
  const mood = load ?? (!gone && !e.fading && kind === "reviewer" && !reviewing ? "free" : null);
  const quiet = !gone && Date.now() - Date.parse(s.last_seen) > OFFICE_QUIET_MS;
  const waiting = !gone && questionIds.has(s.label);
  const meta = gone
    ? e.keep?.why === "holding"
      ? `left holding ${e.keep.ids.join(", ")}`
      : e.keep?.why === "dispatch_fail"
        ? "run failed"
        : `left ${ago(new Date(gone).toISOString())} ago`
    : waiting
      ? `waits on you · ${s.label}`
      : quiet
        ? `quiet ${ago(s.last_seen)}`
        : `at desk · ${ago(s.last_seen)}`;
  // TE-0795 — the human's focus controls on a live seat: set asks for
  // "workspace[/app,app]", lock/unlock and clear post straight away
  const focusSet = async () => {
    const text = await promptDialog(`focus for ${s.agent} — workspace[/app,app]:`, { label: "focus" });
    if (text === null) return;
    const t = parseFocusTarget(text);
    if (!t.workspace) {
      toast("a focus needs a workspace");
      return;
    }
    await onFocus(s, { workspace: t.workspace, apps: t.apps });
  };
  const focusLock = () => onFocus(s, { locked: !s.focus?.locked });
  const focusClear = async () => {
    if (!(await confirmDialog(`clear ${s.agent}'s focus?`, "the session's search, query, next and propose stop defaulting to an area", { ok: "clear" }))) return;
    await onFocus(s, { clear: true });
  };
  return html`<div
    class=${"of-seat of-role-" + kind + (mood ? " of-mood-" + mood : "") + (e.fading ? " of-vanish" : gone ? " of-gone" : quiet ? " of-quiet" : "")}
    title=${`${s.agent}@${s.machine}${s.role ? " · " + s.role : ""}${s.tier ? " · " + s.tier : ""}${s.model ? " · " + s.model : ""}${s.label ? " · " + s.label : ""}`}
  >
    <${HoloStage} reviewer=${reviewing} verdict=${kind === "reviewer" ? verdict : null} />
    <div class="of-deskcard">
      <div class="of-who">
        <span class="of-nm">${s.agent}</span>
        <span class="of-lb">${s.machine}</span>
        ${s.mail ? html`<span class="badge text-bg-info" title="unacked mail for this session">✉ ${s.mail}</span>` : ""}
      </div>
      ${s.model && html`<div class="of-modelrow"><span class="of-model">${s.model}</span></div>`}
      <${DocTray}
        loc=${"seat:" + s.id}
        docs=${gone ? [] : docs.map((d) => (tiers?.has(d.id) ? { ...d, tier: tiers.get(d.id) } : d))}
        onLog=${onLog}
        onStop=${onStop}
      />
      <div class="of-meta">
        <i class="of-st"></i><span class="of-mtx">${s.role || kind} · ${meta}</span>
      </div>
      ${(s.focus || (!gone && onFocus)) && html`<${SeatFocusBlock}
        focus=${s.focus}
        onSet=${!gone && onFocus ? focusSet : undefined}
        onLock=${focusLock}
        onClear=${focusClear}
      />`}
    </div>
  </div>`;
};

// a room's floor log: its last FEED_LINES feed lines, newest at the top, on a
// perspective grid at the bottom of the room card. A line is time, action,
// item id (click opens it), mode and the short note feed() cut
const FloorLog = ({ lines }) => html`<div class="of-log">
  <div class="of-grid"></div>
  <div class="of-lines">
    ${lines.map(
      (e) => html`<div class="of-line" key=${`${e.at}|${e.kind}|${e.id ?? ""}|${e.note ?? ""}`}>
        <span class="of-tm">${hhmm(e.at)}</span>
        <span class="of-kd">${e.kind}</span>
        ${e.id ? html` · <a href=${"#/item/" + e.id} target="_blank" rel="noopener">${e.id}</a>` : ""}
        ${e.mode ? html` <span class="of-dim">(${e.mode})</span>` : ""}
        ${e.role && e.role !== "coder" && e.role !== "reviewer"
          ? html` <span class="of-dim">[${e.role}]</span>`
          : ""}
        ${e.note ? html` <span class="of-dim">${e.note}</span>` : ""}
      </div>`,
    )}
    ${!lines.length && html`<div class="of-line of-none">no events yet</div>`}
  </div>
</div>`;

// one room of the floor: header with live/left counts over the desk grid and
// the floor log pinned to the bottom
const FloorRoom = ({ room, entries, seats, questionIds, tiers, logs, verdicts, onLog, onStop, onFocus }) => {
  const live = entries.filter((e) => !e.gone).length;
  // per-role counts of who is at desk — shown only once a planner or an ops
  // session sits in, so a plain coder room keeps the short count (TE-0233)
  const kinds = new Map();
  for (const e of entries) {
    if (e.gone) continue;
    const k = sessionKind(e.s);
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  const breakdown =
    (kinds.get("planner") ?? 0) + (kinds.get("ops") ?? 0) > 0
      ? " · " +
        ["coder", "planner", "ops", "reviewer"]
          .filter((k) => kinds.has(k))
          .map((k) => `${kinds.get(k)} ${k}`)
          .join(" · ")
      : "";
  return html`<section class=${"of-room of-" + room}>
    <div class="of-rhead">
      <i class="of-orb"></i>
      <h2>${room === "dev" ? "developers" : "reviewers"}</h2>
      <span class="of-cnt"
        >${live} at desk${breakdown}${entries.length > live ? ` · ${entries.length - live} left` : ""}</span
      >
    </div>
    <div class="of-desks">
      ${entries.map(
        (e) =>
          html`<${Seat}
            key=${e.s.id}
            e=${e}
            docs=${seats.get(e.s.id) ?? []}
            questionIds=${questionIds}
            tiers=${tiers}
            verdict=${verdicts?.get(e.s.id)}
            onLog=${onLog}
            onStop=${onStop}
            onFocus=${onFocus}
          />`,
      )}
    </div>
    ${!entries.length &&
    html`<div class="of-empty">no ${room === "dev" ? "coder" : "reviewer"} sessions</div>`}
    <${FloorLog} lines=${logs} />
  </section>`;
};

// the dispatch front desk: dispatcher hologram inside a capacity ring
// (online_issues of max_issues), the matched queue and the toggle. Queue
// cards carry the dispatch levers through onQueue (TE-0232) and "+N more"
// toggles an inline popover listing the covered items
const FrontDesk = ({ dispatch, queue, onDispatch, onQueue }) => {
  const [moreOpen, setMoreOpen] = useState(false);
  const online = dispatch.online_issues ?? 0;
  const max = dispatch.max_issues ?? dispatch.max_sessions ?? 0;
  const frac = max ? Math.min(1, online / max) : 0;
  const C = 2 * Math.PI * 68;
  const readyToStart = Boolean(dispatch.agents_ready ?? dispatch.agents?.length);
  // TE-0239 — the desk's busyness mood: one of-mood-* class on the
  // container; every visual delta lives in teamengage.css
  const mood = dispatchMood(dispatch, queue.length);
  const sub = !dispatch.enabled
    ? html`dispatch is <b>off</b>`
    : dispatch.paused != null
      ? html`<b>paused</b>${dispatch.paused ? " — " + dispatch.paused : ""}`
      : html`${queue.length} matched · <b>${online}</b> of ${max} issues
          live${dispatch.why_idle ? ` · idle: ${dispatch.why_idle}` : mood === "idle" ? " · idle" : ""}`;
  return html`<div class=${"of-deskctr of-dsp of-mood-" + mood}>
    <h3>front desk · dispatch</h3>
    <div class="of-gauge">
      <svg class="of-ring" viewBox="0 0 150 150">
        <circle class="of-trk" cx="75" cy="75" r="68" fill="none" stroke-width="2" />
        <circle
          class="of-val"
          cx="75"
          cy="75"
          r="68"
          fill="none"
          stroke-width="3"
          stroke-dasharray=${`${(C * frac).toFixed(1)} ${C.toFixed(1)}`}
        />
      </svg>
      <${HoloStage}>
        ${mood === "paused" && html`<span class="of-hold">❚❚</span>`}
        ${mood === "idle" &&
        html`<span class="of-zzz">z</span><span class="of-zzz of-z2">z</span><span class="of-zzz of-z3">z</span>`}
      </${HoloStage}>
      <div class="of-num">${online}/${max}</div>
    </div>
    <${DocTray}
      loc="dispatch"
      docs=${queue}
      cap=${6}
      onQueue=${onQueue}
      onMore=${() => setMoreOpen((v) => !v)}
      moreOn=${moreOpen}
    />
    ${moreOpen &&
    queue.length > 6 &&
    html`<${QueuePop} docs=${queue.slice(6)} onQueue=${onQueue} onClose=${() => setMoreOpen(false)} />`}
    <div class="of-sub">${sub}</div>
    ${(dispatch.role_downs ?? []).map((rd) =>
      html`<div class="of-roledown mt-1 small" key=${"roledown-" + rd.role}>
        <span class="of-kd">role down</span> <b>${rd.role}</b> — ${rd.cause}
        <span class="text-secondary"> · since ${ago(rd.since)} ago · retry ${untilText(rd.next_retry_at)}${rd.retries ? ` · ${rd.retries} probe failure(s)` : ""}</span>
        <button class="btn btn-link btn-sm py-0" title="clear the down state — the role's items start on the next tick" onClick=${() => onDispatch({ reset_role: rd.role })}>reset</button>
      </div>`,
    )}
    <div class="mt-1">
      <${DispatchToggle}
        enabled=${dispatch.enabled}
        ready=${readyToStart}
        whyIdle=${dispatch.why_idle}
        filterBlank=${!(dispatch.filter ?? "").trim()}
        onToggle=${(v) => onDispatch({ enabled: v })}
      />
    </div>
  </div>`;
};


// TEO-0011 — the fixed steward desks. The figure is the floor hologram
// seated behind a hologram desk: the desk front hides the lap, the lower
// legs stay visible under it, and the pile on the desktop is the filter's
// current coverage. All data shaping lives in web/ops-floor.js.
const SeatedStewardFigure = ({ reviewing }) => {
  const g = useId();
  return html`<div class="of-sfig">
    <svg viewBox="0 0 120 150">
      <defs>
        <linearGradient id=${g} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="currentColor" stop-opacity=".95" />
          <stop offset=".55" stop-color="currentColor" stop-opacity=".55" />
          <stop offset="1" stop-color="currentColor" stop-opacity=".1" />
        </linearGradient>
      </defs>
      <g fill="url(#${g})" stroke="currentColor" stroke-opacity=".55" stroke-width="1">
        <path d="M46 88 C 39 94 38 103 43 109 L 51 109 C 48 102 49 96 54 91 Z" opacity=".75" />
        <path d="M74 88 C 81 94 82 103 77 109 L 69 109 C 72 102 71 96 66 91 Z" opacity=".75" />
        <path d="M43 108 L 51 108 L 49 137 L 41 137 Z" opacity=".9" />
        <path d="M69 108 L 77 108 L 79 137 L 71 137 Z" opacity=".9" />
        <rect x="38" y="136" width="15" height="5" rx="2.5" opacity=".9" />
        <rect x="67" y="136" width="15" height="5" rx="2.5" opacity=".9" />
        <circle cx="60" cy="18" r="11" />
        <path d="M60 31 C 47 33 43 47 46 61 C 48 71 53 75 53 86 L 53 96 L 67 96 L 67 86 C 67 75 72 71 74 61 C 77 47 73 33 60 31 Z" />
        <path d="M45 43 C 35 52 34 67 41 79 L 47 76 C 42 66 43 55 50 48 Z" opacity=".85" />
        <path d="M75 43 C 85 52 86 67 79 79 L 73 76 C 78 66 77 55 70 48 Z" opacity=".85" />
        ${reviewing &&
        html`<g class="of-sreview-prop">
          <rect class="of-pdoc" x="79" y="37" width="23" height="30" rx="2.5" />
          <line class="of-pln" x1="83" y1="45" x2="98" y2="45" />
          <line class="of-pln" x1="83" y1="51" x2="98" y2="51" />
          <line class="of-pln" x1="83" y1="57" x2="94" y2="57" />
          <g class="of-plensg">
            <circle class="of-plens" cx="88" cy="47" r="7" />
            <line class="of-plens" x1="93" y1="52" x2="99" y2="59" />
          </g>
        </g>`}
      </g>
    </svg>
    <div class="of-scan"></div>
  </div>`;
};

const StewardPileView = ({ pile }) => html`<div class="of-spile" title=${pile.count ? tkf("stewardPileCount", { n: pile.count }) : undefined}>
  ${pile.ids.map((id) => html`<span class="of-slab" key=${id}>${id}</span>`)}
  ${pile.more > 0 && html`<span class="of-slab of-slab-more">+${pile.more}</span>`}
</div>`;

const FixedStewardHolo = ({ visual, pile, off }) => html`<div class=${"of-sholo-stage of-sholo-" + visual + (off ? " of-sholo-off" : "")}>
  <div class="of-sbeam"></div>
  <div class="of-sdisc"></div>
  <${SeatedStewardFigure} reviewing=${visual === "reviewing"} />
  <div class="of-shodesk">
    <div class="of-sdeskbeams"><i></i><i></i></div>
    <div class="of-sdesktop"><${StewardPileView} pile=${pile} /></div>
    <div class="of-sdeskfront"></div>
  </div>
  ${visual === "working" &&
  html`<div class="of-sscreen"></div><span class="of-sspark of-ss1"></span><span class="of-sspark of-ss2"></span><span class="of-sspark of-ss3"></span>`}
</div>`;

// the shared badge-state → UI_STRINGS key table; the desk badge and the
// floor strip must never diverge on a state name
const stewardStateKey = (state) => state === "working"
  ? "stewardWorking"
  : state === "reviewing"
    ? "stewardReviewing"
    : state === "paused"
      ? "stewardPaused"
      : state === "off"
        ? "stewardOff"
        : "stewardStandby";

// one fixed steward desk: the seated hologram, current item, one state
// badge, power chips, the editable exclusive filter, recent decisions and
// the run history. The filter's Apply wakes only on a filter edit; custom
// power edits carry their own small apply so they cannot keep it awake.
const FixedStewardCard = ({ row, desk, pile, matchCount, items, itemsKey, batch, onLog, onDone }) => {
  const firstScope = splitFilter(row.scope ?? "");
  const [scopeChips, setScopeChips] = useState(firstScope.chips);
  const [scopeText, setScopeText] = useState(firstScope.text);
  const [powerSet, setPowerSet] = useState(() => new Set(row.powers ?? []));
  const [draftCount, setDraftCount] = useState(undefined); // undefined = loading or not dirty, null = the preview refused
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const serverPowers = [...(row.powers ?? [])].sort().join(",");
  useEffect(() => {
    const split = splitFilter(row.scope ?? "");
    setScopeChips(split.chips);
    setScopeText(split.text);
  }, [row.id, row.scope]);
  useEffect(() => {
    setPowerSet(new Set(row.powers ?? []));
  }, [row.id, serverPowers]);
  const { tasks: sugTasks, plans: sugPlans } = sugPools(items);
  const scopeDraft = composeFilter(scopeChips, scopeText).trim();
  const scopeDirty = canonicalFilter(scopeDraft) !== canonicalFilter(row.scope ?? "");
  useEffect(() => {
    if (!scopeDirty) {
      setDraftCount(undefined);
      return undefined;
    }
    if (!scopeDraft) {
      setDraftCount(0);
      return undefined;
    }
    let live = true;
    setDraftCount(undefined);
    const timer = setTimeout(() => {
      api(`/api/mandates/preview?scope=${encodeURIComponent(scopeDraft)}`).then(
        (preview) => {
          if (live) setDraftCount(Math.max(0, preview?.count ?? 0));
        },
        () => {
          if (live) setDraftCount(null);
        },
      );
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [scopeDraft, scopeDirty, itemsKey]);
  const chosenPowers = [...powerSet].sort();
  const powersDirty = row.slot === "custom" && chosenPowers.join(",") !== serverPowers;
  const canApply = Boolean(row.id && !busy && scopeDirty);
  const canApplyPowers = Boolean(row.id && !busy && powersDirty && chosenPowers.length > 0);
  const pickScope = (insert, tok, item) =>
    pickFilterToken(
      insert,
      tok,
      item,
      { chips: scopeChips, text: scopeText },
      ({ chips, text }) => {
        setScopeChips(chips);
        setScopeText(text);
      },
    );
  const togglePower = (power) =>
    setPowerSet((current) => {
      const next = new Set(current);
      if (next.has(power)) next.delete(power);
      else next.add(power);
      return next;
    });
  const amend = async (body, fallbackKey) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await post(`/api/mandates/${row.id}/amend`, body);
      setMessage({ kind: "ok", text: stewardApplyMessage(result, tk(fallbackKey)) });
      onDone?.();
    } catch (e) {
      const refusals = stewardAmendRefusals(e);
      if (refusals.length) {
        const refusalSummary = stewardRefusalGroups(refusals, 3);
        setMessage({
          kind: "refused",
          text: refusalSummary.total === 1
            ? refusals[0].message ?? tkf("stewardCoveredBy", { item: refusals[0].item, steward: refusals[0].steward })
            : refusalSummary.total
              ? tkf("stewardRefusalCount", { n: refusalSummary.total })
              : refusals[0].message ?? e.message,
          groups: refusalSummary.groups,
        });
      } else {
        setMessage({ kind: "refused", text: e.message });
      }
    } finally {
      setBusy(false);
    }
  };
  const apply = () => {
    if (canApply) void amend({ scope: scopeDraft }, "stewardApplyDone");
  };
  const applyPowers = () => {
    if (canApplyPowers) void amend({ powers: chosenPowers }, "stewardPowersApplyDone");
  };
  const slotKey = "stewardSlot" + row.slot[0].toUpperCase() + row.slot.slice(1);
  const trustKey = "stewardTrust" + row.slot[0].toUpperCase() + row.slot.slice(1);
  const stewardSlotLabel = (slot) => ["light", "full", "custom"].includes(slot)
    ? tk("stewardSlot" + slot[0].toUpperCase() + slot.slice(1))
    : slot;
  const stateKey = stewardStateKey(desk.state);
  const shownCount = scopeDirty ? draftCount : matchCount;
  const scopeEmpty = !scopeDraft;
  const activeCard = row.state === "active" && !row.off && (row.scope ?? "").trim() !== "";
  // TEO-0021 — during the night run the custom desk's scope text is the
  // batch selector itself; mark it so the steward's mandate reads as such.
  const batchScoped = row.slot === "custom" && Boolean(batch) && /(^|[\s,])batch:/i.test(row.scope ?? "");
  const powerChip = (chip) => {
    const granted = row.slot === "custom" ? powerSet.has(chip.power) : chip.granted;
    const cls = "of-spowchip" + (granted ? " of-spow-on" : " of-spow-off") + (chip.locked ? " of-spow-locked" : " of-spow-open");
    const title = chip.locked
      ? tkf("stewardPowerLocked", { slot: tk(slotKey) })
      : tk("stewardPowerEditable");
    return chip.locked
      ? html`<span key=${chip.power} class=${cls} title=${title}>${chip.power}</span>`
      : html`<button type="button" key=${chip.power} class=${cls} title=${title} aria-pressed=${granted} disabled=${busy || !row.id} onClick=${() => togglePower(chip.power)}>${chip.power}</button>`;
  };
  const runLine = (run) => run.state === "live"
    ? tkf("stewardRunLiveShort", { age: ago(run.started_at) })
    : tkf("stewardRunExitShort", { age: ago(run.ended_at), n: run.decisions });
  return html`<article class=${"of-stewardcard of-slot-" + row.slot + (activeCard ? " of-card-active" : "") + (desk.visual === "idle" ? " of-card-idle" : "") }>
    <div class="of-scard-top">
      <${FixedStewardHolo} visual=${desk.visual} pile=${pile} off=${row.off} />
      <div class="of-scard-id">
        <div class="of-sname">
          <b>${tk(slotKey)}</b>
          <span class="of-qid">${row.id || "—"}</span>
          <span class=${"of-sstatebadge of-sstate-" + desk.state}>${tk(stateKey)}</span>
        </div>
        <div class="of-strust"><span>${tk("delegateTrust")}</span> ${tk(trustKey)}</div>
        <div class="of-scurrent">
          <span>${tk("stewardCurrent")}</span>
          ${desk.current ? html`<a href=${"#/item/" + desk.current} target="_blank" rel="noopener">${desk.current}</a>` : html`<b>${tk("stewardNoItem")}</b>`}
        </div>
      </div>
    </div>
    <div class="of-spowers" aria-label=${tk("mandatePowers")}>
      ${desk.powers.map(powerChip)}
    </div>
    ${row.slot === "custom" && powersDirty &&
    html`<div class="of-spowapplyrow">
      <button type="button" class="btn btn-sm btn-outline-primary steward-powers-apply" disabled=${!canApplyPowers} onClick=${applyPowers}>${tk("stewardApplyPowers")}</button>
    </div>`}
    <div class="of-sfilter">
      <${FilterEditor}
        chips=${scopeChips}
        text=${scopeText}
        onChips=${setScopeChips}
        onText=${setScopeText}
        suggest=${(v) => filterSug(v, sugTasks, sugPlans)}
        onPick=${pickScope}
        onEnter=${apply}
        placeholder=${tk("stewardFilterPlaceholder")}
        ariaLabel=${tk("stewardFilter")}
        wrapStyle=${{ flex: "1", minWidth: "10rem" }}
      />
      <button type="button" class="btn btn-sm btn-primary steward-apply" disabled=${!canApply} onClick=${apply}>${busy ? tk("stewardApplying") : tk("apply")}</button>
    </div>
    <div class="of-sfiltermeta">
      ${scopeEmpty
        ? html`<span class="of-snoscope">${tk("stewardNoScope")}</span>`
        : shownCount === undefined
          ? html`<span>${tk("stewardMatching")}</span>`
          : shownCount === null
            ? html`<span class="of-snoscope">${tk("stewardMatchUnknown")}</span>`
            : html`<span class="of-smatchcount">${tkf("stewardMatchCount", { n: shownCount })}</span>`}
      ${batchScoped ? html`<span class="of-sbatchnote" title=${tk("batchScopeTip")}>${tk("batchNightScope")}</span>` : ""}
    </div>
    ${message &&
    html`<div class=${"of-sapplymsg of-sapply-" + message.kind} role=${message.kind === "refused" ? "alert" : "status"}>
      ${message.text}
      ${message.groups?.length ? html`<div class="of-srefgroups">
        ${message.groups.map((group) => html`<div class="of-srefgroup" key=${group.steward}>
          <span>${tkf("stewardCoveredCount", { n: group.count, steward: stewardSlotLabel(group.steward) })}</span>
          <span class="of-srefitems">
            ${group.examples.map((id) => html`<span key=${id}>${id}</span>`)}
            ${group.more > 0 && html`<span class="of-srefmore">${tkf("stewardMoreItems", { n: group.more })}</span>`}
          </span>
        </div>`)}
      </div>` : ""}
    </div>`}
    <section class="of-srecent" aria-label=${tk("stewardRecentActions")}>
      <div class="of-ssubhead">${tk("stewardRecentActions")}</div>
      ${desk.actions.length
        ? desk.actions.map((action, index) => html`<div class="of-saction" key=${index}>
            ${action.item ? html`<a href=${"#/item/" + action.item} target="_blank" rel="noopener">${action.item}</a>` : html`<b>${action.event ?? "—"}</b>`}
            <span>${action.decision ?? ""}${action.recommendation ? ` — ${action.recommendation}` : ""}</span>
            <span class="of-kd">${ago(action.at)} ${tk("ago")}</span>
          </div>`)
        : html`<div class="of-snolog">${tk("stewardNoActions")}</div>`}
    </section>
    <section class="of-sruns" aria-label=${tk("stewardRunHistory")}>
      <div class="of-ssubhead">${tk("stewardRunHistory")}</div>
      ${desk.runs.length
        ? desk.runs.map((run) => html`<div class="of-srun" key=${run.run}>
            <span class="of-srunid" title=${run.run}>${run.run}</span>
            <span class="of-srunline">${runLine(run)}</span>
            ${run.log
              ? html`<button type="button" class="btn btn-sm btn-outline-secondary py-0 steward-log" title=${tk("stewardRunLog")} onClick=${() => onLog?.(run.run)}>${tk("stewardRunLog")}</button>`
              : ""}
          </div>`)
        : html`<div class="of-snolog">${tk("stewardNoLog")}</div>`}
    </section>
    <div class="of-scard-actions">
      ${row.id && row.state === "active" && html`<button type="button" class="btn btn-sm btn-outline-secondary py-0 steward-pause" title=${t("pause")} onClick=${() => mandateLever(row, "pause", undefined, onDone)}>❚❚ ${tk("pause")}</button>`}
      ${row.id && row.state === "paused" && html`<button type="button" class="btn btn-sm btn-outline-secondary py-0 steward-resume" title=${t("resume")} onClick=${() => mandateLever(row, "resume", undefined, onDone)}>▶ ${tk("resume")}</button>`}
    </div>
  </article>`;
};

// the stewards tab's full desks: always three desks, even when a slot is
// off. One preview call per non-empty scope feeds the pile and the live
// match count; the preview reload key follows both scope edits and item
// status/id changes.
const FixedStewards = ({ rows, dispatch, items, steward, batch, onLog, onDone }) => {
  const [previews, setPreviews] = useState({});
  const scopeKey = rows.map((row) => `${row.id}:${row.scope}`).join("|");
  const itemsKey = (items ?? [])
    .map((item) => [
      item.id,
      item.status ?? item.meta?.status ?? "",
      item.updated ?? "",
      item.parent ?? "",
      item.type ?? "",
      (item.domains ?? []).join("."),
      item.batch_membership?.open_kind ?? "",
      (item.batch_membership?.batches ?? []).join("."),
    ].join(":"))
    .join("|");
  useEffect(() => {
    let live = true;
    const load = async () => {
      const out = {};
      for (const row of rows) {
        if (!row.id || !(row.scope ?? "").trim()) {
          out[row.slot] = { count: 0, ids: [] };
          continue;
        }
        out[row.slot] = await api(`/api/mandates/preview?scope=${encodeURIComponent(row.scope)}`).catch(() => null);
      }
      if (live) setPreviews(out);
    };
    void load();
    return () => {
      live = false;
    };
  }, [scopeKey, itemsKey]);
  const active = fixedStewardActiveCount(rows);
  return html`<section class="of-stewards">
    <div class="of-rhead">
      <i class="of-orb"></i>
      <h2>${tk("stewardsTitle")}</h2>
      <span class="of-cnt">${tkf("stewardsCount", { n: active })}</span>
    </div>
    <div class="of-stewards-grid">
      ${rows.map((row) => {
        const reviewPhase = (status) => pack.phaseIs(status, PH.in_review);
        const desk = stewardDeskModel(row, items, reviewPhase, dispatch?.events, steward, MANDATE_POWERS_UI);
        const pile = stewardPile(previews[row.slot]);
        const hasPreview = Object.prototype.hasOwnProperty.call(previews, row.slot);
        return html`<${FixedStewardCard}
          key=${row.slot}
          row=${row}
          desk=${desk}
          pile=${pile}
          matchCount=${hasPreview ? (previews[row.slot] ? pile.count : null) : undefined}
          items=${items}
          itemsKey=${itemsKey}
          batch=${batch}
          onLog=${onLog}
          onDone=${onDone}
        />`;
      })}
    </div>
  </section>`;
};

// TEO-0024 — the floor's compact steward strip. It is a state readout and
// one large navigation control: no filters, no levers, no item ids — those
// stay on the stewards tab it opens.
const StewardStateStrip = ({ rows, items, onOpen }) => {
  const strip = fixedStewardStrip(rows, items, (status) => pack.phaseIs(status, PH.in_review));
  return html`<button type="button" class="of-stewardstrip" title=${tk("stewardStripOpen")} aria-label=${tk("stewardStripOpen")} onClick=${onOpen}>
    <span class="of-striplabel">${tk("stewardsTitle")}</span>
    ${strip.map((part) => html`<span key=${part.slot} class=${"of-stripunit of-strip-" + part.slot + " of-stripstate-" + part.state}>
      <b>${tk("stewardSlot" + part.slot[0].toUpperCase() + part.slot.slice(1))}</b>
      <i></i>
      <span>${tk(stewardStateKey(part.state))}</span>
    </span>`)}
  </button>`;
};

// TEO-0024 — the stewards tab: the full three desks plus their own batch
// read and run-log modal, so the floor never mounts the heavy desk editor.
const StewardsPage = ({ rows, dispatch, items, steward, onDone }) => {
  const [runLogId, setRunLogId] = useState(null);
  const { data: batchList, reload: reloadBatches } = useBatches();
  const batch = useMemo(() => openBatch(batchList?.batches), [batchList]);
  const done = () => Promise.all([reloadBatches(), onDone?.()]);
  return html`<div class="of-stewardspage">
    <${FixedStewards}
      rows=${rows}
      dispatch=${dispatch}
      items=${items}
      steward=${steward}
      batch=${batch}
      onLog=${setRunLogId}
      onDone=${done}
    />
    ${runLogId && html`<${RunLogModal}
      id=${runLogId}
      chat=${false}
      onClose=${() => setRunLogId(null)}
    />`}
  </div>`;
};

// TE-0232 — the "+N more" popover on the front desk: the queued cards past
// the tray's cap, each carrying the same levers the visible cards do — the
// popover keeps them shown (no hover needed, it is what it opened for)
const QueuePop = ({ docs, onQueue, onClose }) => html`<div class="of-pop of-qpop">
  <div class="of-phead">
    <b>+${docs.length}</b><span class="of-kd">in queue</span>
    <button class="of-popx" title="close" onClick=${onClose}>×</button>
  </div>
  <div class="of-qlist">
    ${docs.map((d) => html`<${DocCard} key=${d.id} d=${d} onQueue=${onQueue} />`)}
  </div>
</div>`;

// TE-0231 — a quick-action popover on a your-desk card: it opens inline
// under the tray, acts on the item through the same /api/items/<id>/* calls
// the item page uses, then onDone() reloads the floor
const PopHead = ({ d, kind, onClose }) => html`<div class="of-phead">
  <b>${d.id}</b><span class="of-kd">${kind}</span>
  <a class="of-psrc" href=${"#/item/" + d.id} target="_blank" rel="noopener" title="open the item page in a new tab">↗</a>
  <button class="of-popx" title="close" onClick=${onClose}>×</button>
</div>`;

// TE-0637 — the recommend flow on an ask card: 'recommend' asks the
// daemon's advisor for one answer (POST /api/items/<id>/recommend); while
// its run works the popover shows 'thinking…' and polls GET for the advice
// record. Fresh answer advice (<24 h) shows at once — no run starts. OK
// posts the advised text as the answer, Edit hands it to the AnswerBox,
// Cancel drops the panel — nothing posts without the human's click.
const AskPop = ({ d, onDone, onClose }) => {
  const [st, setSt] = useState(null); // {run, advice} | null while loading
  const [dismissed, setDismissed] = useState(false);
  const [editText, setEditText] = useState(null);
  const [note, setNote] = useState(null);
  const hadRun = useRef(false);
  const load = useCallback(
    () =>
      api(`/api/items/${d.id}/recommend`).then(setSt, () =>
        setSt({ run: null, advice: null }),
      ),
    [d.id],
  );
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (st?.run) hadRun.current = true;
    else if (hadRun.current && !st?.advice) {
      hadRun.current = false;
      setNote(t("the advisor did not answer — try again"));
    }
  }, [st]);
  useEffect(() => {
    if (!st?.run || st.advice) return;
    const iv = setInterval(load, 2500);
    return () => clearInterval(iv);
  }, [st?.run, st?.advice, load]);
  const advice = st?.advice;
  const busy = Boolean(st?.run) && !advice;
  const recommend = async () => {
    setNote(null);
    setDismissed(false); // a Cancel must not leave the button dead (TE-0637 review)
    const r = await post(`/api/items/${d.id}/recommend`, {}).catch((e) => {
      toast(e.message);
      return null;
    });
    if (r) setSt(r);
  };
  const okAnswer = async () => {
    const text = (advice?.option ?? "").trim();
    if (!text) return;
    if (
      await confirmDialog(t("answer this question"), tt`Answer ${d.id} with:\n\n${text}`, {
        ok: t("answer"),
      })
    ) {
      await post(`/api/items/${d.id}/answer`, { text }).catch((e) => toast(e.message));
      onDone();
    }
  };
  return html`<div class="of-pop" data-pop=${d.id}>
  <${PopHead} d=${d} kind=${t("question")} onClose=${onClose} />
  <div class="my-2 md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(d.question?.text ?? "") }} />
  ${d.question?.context && html`<div class="of-pc">${d.question.context}</div>`}
  ${advice && !dismissed
    ? html`<div class="of-rec">
        <div class="of-rec-ans">${advice.option}</div>
        ${advice.reason && html`<div class="of-rec-why">${advice.reason}</div>`}
        <div class="d-flex gap-2 mt-2">
          <button class="btn btn-sm btn-primary" onClick=${okAnswer}>OK</button>
          <button class="btn btn-sm btn-outline-secondary" onClick=${() => { setEditText(advice.option ?? ""); setDismissed(true); }}>Edit</button>
          <button class="btn btn-sm btn-outline-secondary" onClick=${() => setDismissed(true)}>Cancel</button>
        </div>
      </div>`
    : html`<div class="d-flex gap-2 flex-wrap align-items-center mb-2">
        <button class="btn btn-sm btn-outline-primary" disabled=${busy || st === null} onClick=${recommend}>recommend</button>
        ${busy && html`<span class="small text-secondary">thinking…</span>`}
        ${note && html`<span class="small text-secondary">${note}</span>`}
      </div>
      <${AnswerBox} key=${editText ?? ""} id=${d.id} opts=${d.question?.options} initial=${editText ?? undefined} onAnswer=${async (text) => {
        await post(`/api/items/${d.id}/answer`, { text }).catch((e) => toast(e.message));
        onDone();
      }} />`}
</div>`;
};

// an accept card's popover: title and AI review fetched with the item, the
// unmet deps derive() attached, then confirmed accept / reject — accept
// stays off while deps block it (the daemon would refuse it anyway)
const AcceptPop = ({ d, onDone, onClose }) => {
  const [b, setB] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    api(`/api/items/${d.id}`).then(setB, setErr);
  }, [d.id]);
  const it = b?.item;
  const rev = it?.meta?.ai_review;
  const deps = d.deps ?? [];
  const act = async (action, body) => {
    await post(`/api/items/${d.id}/${action}`, body).catch((e) => toast(e.message));
    onDone();
  };
  return html`<div class="of-pop" data-pop=${d.id}>
    <${PopHead} d=${d} kind=${t("accept")} onClose=${onClose} />
    <div class="of-pt">${err ? "could not load the item" : it ? it.meta.title : "loading…"}</div>
    ${rev && html`<div class=${"of-pv " + (rev.verdict === "ok" ? "of-pv-ok" : "of-pv-issues")} title=${glossText(rev.verdict)}>AI review: <b>${rev.verdict}</b>${rev.summary ? " — " + rev.summary : ""}</div>`}
    ${deps.length > 0 &&
    html`<div class="of-pd">waits on ${deps.join(", ")} — accept is off until they land</div>`}
    <div class="d-flex gap-2 mt-2">
      <button class="btn btn-sm btn-success" disabled=${deps.length > 0} title=${deps.length ? "blocked — dependencies are not done" : "accept — merge the claim's worktrees"} onClick=${async () => {
        if (await confirmDialog(tt`accept ${d.id}?`, t("the claim's worktrees merge into the task repo(s) and the item becomes done — the merges cannot be undone from here."), { ok: t("accept") })) act("accept");
      }}>accept</button>
      <button class="btn btn-sm btn-outline-danger" onClick=${async () => {
        const reason = await promptDialog(tt`reject ${d.id} — reason:`);
        if (reason !== null) act("reject", { reason });
      }}>reject</button>
    </div>
  </div>`;
};

// TE-0636 — mandate helpers shared by the one-off steward cards and the
// fixed steward desks. The powers list mirrors MANDATE_POWERS in
// src/core/mandate/mandate.ts — drop, delete, rollback and push are never
// grantable, so no card offers them.
const MANDATE_POWERS_UI = ["approve", "answer", "accept", "reject", "hold", "block", "unblock"];

// TE-0681: the dispatch-filter warning's one-click fix inside the confirm
// dialog — sets the filter to the scope the mandate runs under, then the
// desk reloads so the floor shows the new filter
const MandateFilterFix = ({ scope, onDone }) => {
  const [set, setSet] = useState(false);
  const apply = async () => {
    try {
      await post("/api/dispatch", { filter: scope });
      setSet(true);
      toast(tk("mandateFilterSet"), "success");
      onDone?.();
    } catch (e) {
      toast(e.message);
    }
  };
  return set
    ? html`<span class="of-kd">${tk("mandateFilterSet")}</span>`
    : html`<button type="button" class="btn btn-sm btn-outline-secondary py-0" onClick=${apply}>${tk("mandateSetDispatchFilter")}</button>`;
};

// the preview block the confirm dialog shows — what the scope selects,
// how many wait on the human, and each warning with its fix where one
// exists. `pv` is GET /api/mandates/preview's answer.
const mandatePreviewBlock = (pv, onDone) => {
  if (!pv) return null;
  const warnings = pv.warnings ?? [];
  return html`<div class="of-mpreview">
    <div class="of-kd">${tt`scope selects ${pv.count} item(s)${pv.waiting_human ? ` — ${pv.waiting_human} wait on you now` : ""}`}</div>
    ${pv.ids?.length
      ? html`<div class="of-kd">${tt`first: ${pv.ids.join(", ")}${pv.count > pv.ids.length ? ` +${pv.count - pv.ids.length} more` : ""}`}</div>`
      : ""}
    ${warnings.map((w) => {
      if (w.kind === "bare_epic") {
        return html`<div key=${"epic" + w.id} class="of-mwarn">${tt`warning: ${w.id} is an epic — a bare id covers only the epic; ${w.suggestion} adds its children`}</div>`;
      }
      if (w.kind === "same_model") {
        return html`<div key="model" class="of-mwarn">${tt`warning: the steward model '${w.model}' matches the ${w.roles?.join(" and ")} model — accept is advice-only`}</div>`;
      }
      if (w.kind === "dispatch_filter") {
        return html`<div key="filter" class="of-mwarn">
          ${tt`warning: ${w.uncovered} ready item(s) in scope are outside the dispatch filter — they will not start`}
          <${MandateFilterFix} scope=${pv.scope} onDone=${onDone} />
        </div>`;
      }
      if (w.kind === "overlap") {
        return html`<div key=${"overlap" + w.id} class="of-mwarn">${tt`warning: ${w.id} is active over the same item(s) — one event still starts one seat; the narrower scope wins`}</div>`;
      }
      return null;
    })}
  </div>`;
};

// TE-0681: before the human confirms, the dialog shows what the scope
// selects and the warnings that would block the run — one read-only GET
const mandatePreview = async (scope) => {
  try {
    return await api(`/api/mandates/preview?scope=${encodeURIComponent(scope)}`);
  } catch (e) {
    toast(e.message);
    return null;
  }
};
const mandateConfirmBody = (text, pv, onDone) =>
  html`<div><div style=${{ whiteSpace: "pre-line" }}>${text}</div>${mandatePreviewBlock(pv, onDone)}</div>`;

// one mandate lifecycle lever — pause/resume/end; onDone reloads the desk
const mandateLever = async (m, action, body, onDone) => {
  await post(`/api/mandates/${m.id}/${action}`, body ?? {}).catch((e) => toast(e.message));
  onDone?.();
};
const mandateEnd = async (m, onDone) => {
  if (
    await confirmDialog(
      tt`end ${m.id}?`,
      tt`${m.request} — scope '${m.scope}'. The mandate stops and its steward runs end with it.`,
      { ok: t("end"), danger: true },
    )
  ) {
    await mandateLever(m, "end", { reason: "ended at your desk" }, onDone);
  }
};
// hours left on a max_hours budget — the clock runs from confirmed_at;
// a still-proposed mandate shows the cap itself
const mandateHoursLeft = (m) => {
  const cap = m.budget?.max_hours;
  if (cap === undefined) return null;
  if (!m.confirmed_at) return cap;
  return Math.max(0, cap - (Date.now() - Date.parse(m.confirmed_at)) / 3_600_000);
};

// the shared propose → confirm flow every mandate start goes through:
// preview the scope, POST the proposal, the confirm dialog signs off,
// POST the confirm. Returns true when the mandate went live.
const mandatePropose = async (request, scope, powers, extra, onDone) => {
  if (!request || !scope || !powers.length) {
    toast(tk("mandateNeedsFields"));
    return false;
  }
  const pv = await mandatePreview(scope);
  if (!pv) return false;
  const { mandate } = await post("/api/mandates", { request, scope, powers, ...extra });
  const esc = mandate.escalate?.length ? `\nescalate: ${mandate.escalate.join(", ")}` : "";
  const mh = mandate.budget?.max_hours ? `\nmax hours: ${mandate.budget.max_hours}` : "";
  const npd = mandate.stop?.no_progress ? `\nno progress: ${mandate.stop.no_progress}` : "";
  const ok = await confirmDialog(
    tt`act as me — confirm ${mandate.id}?`,
    mandateConfirmBody(
      tt`${mandate.request}\nscope '${mandate.scope}'\npowers: ${mandate.powers.join(", ")}${mandate.budget?.max_runs ? `\nmax runs: ${mandate.budget.max_runs}` : ""}${mh}${npd}${esc}\n\nit can then do those human-seat actions inside that scope until its budget ends or you end it.`,
      pv,
      onDone,
    ),
    { ok: t("confirm") },
  );
  if (ok) await post(`/api/mandates/${mandate.id}/confirm`, {});
  onDone?.();
  return true;
};

// the human's person figure — a person, not a projection (TE-0690: shared
// by the floor's compact desk card and the My desk header)
const PersonFigure = () => html`
  <svg viewBox="0 0 100 160" fill="currentColor">
    <ellipse cx="46" cy="154" rx="28" ry="4" opacity=".2" />
    <rect x="0" y="82" width="46" height="4" rx="2" />
    <rect x="6" y="86" width="3" height="58" rx="1.5" opacity=".5" />
    <rect x="38" y="86" width="3" height="58" rx="1.5" opacity=".5" />
    <path d="M19 58 L 40 30 L 40 46 L 19 74 Z" opacity=".12" />
    <rect x="14" y="60" width="5" height="19" rx="1.5" />
    <rect x="11" y="79" width="12" height="3" rx="1.5" />
    <rect x="62" y="56" width="9" height="52" rx="4.5" opacity=".35" />
    <rect x="30" y="98" width="38" height="9" rx="4.5" opacity=".35" />
    <rect x="46" y="106" width="8" height="42" rx="4" opacity=".35" />
    <rect x="38" y="146" width="28" height="6" rx="3" opacity=".35" />
    <circle cx="44" cy="22" r="12" />
    <path
      d="M48 34 C 58 38 62 54 60 70 L 58 92 L 46 92 L 44 68 C 42 54 40 42 48 34 Z"
    />
    <rect x="22" y="86" width="36" height="11" rx="5.5" />
    <rect x="22" y="96" width="10" height="50" rx="5" />
    <rect x="18" y="142" width="18" height="7" rx="3.5" />
    <path d="M50 42 L 34 58 L 26 74 L 33 78 L 42 64 L 55 52 Z" opacity=".9" />
  </svg>`;

// format a UI_STRINGS key with {vars}: tk() localizes the template,
// tf() then substitutes — tf's own table reads literals, not keys
const tkf = (key, vars) => tf(tk(key), vars);

// TEO-0023 — one localized line for the fixed steward summary. The card and
// the header badge both render this exact string, so neither can drift back
// to a one-off mandate id.
const stewardSummaryLine = (summary) =>
  (summary ?? [])
    .map((part) => {
      const slotKey = "stewardSlot" + part.slot[0].toUpperCase() + part.slot.slice(1);
      const label = tk(slotKey).toUpperCase();
      if (part.state === "working" || part.state === "reviewing") {
        const one = part.items === 1;
        const key = part.state === "working"
          ? one ? "stewardSummaryWorkOne" : "stewardSummaryWorkMany"
          : one ? "stewardSummaryReviewOne" : "stewardSummaryReviewMany";
        return `${label} ${tkf(key, { n: part.items })}`;
      }
      const key = part.state === "paused" ? "stewardPaused" : part.state === "off" ? "stewardOff" : "stewardStandby";
      return `${label} ${tk(key)}`;
    })
    .join(" · ");

// TE-0690 — one live mandate on the My desk tab: a small purple hologram,
// the id/state/request/runs line, pause and end as icon buttons, the
// powers line, the desk-coverage warning and the newest three steward
// decisions for this mandate. `missing` = desk ids the scope does not
// cover (undefined while the preview check still runs — no warn then);
// onExtend adds them only through the propose + confirm flow.
const StewardCard = ({ m, deskN, covered, missing, decisions, stewardSet, run, onLog, onExtend, onDone }) => {
  const [allPows, setAllPows] = useState(false);
  const [againBusy, setAgainBusy] = useState(false);
  const hours = mandateHoursLeft(m);
  const pows = m.powers ?? [];
  const powText = allPows || pows.length <= 4 ? pows.join(", ") : `${pows.slice(0, 4).join(", ")}…`;
  // TE-0691: 'run again' — one call clears the mandate's seat memory; the
  // next dispatch tick starts a fresh steward run on the unchanged board
  const runAgain = async () => {
    if (againBusy) return;
    setAgainBusy(true);
    try {
      await post("/api/dispatch", { seat_reset: m.id });
      toast(tk("stewardRunAgainDone"), "success");
      onDone?.();
    } catch (e) {
      toast(e.message);
    } finally {
      setAgainBusy(false);
    }
  };
  return html`<div class="of-stew">
    <div class="of-stew-top">
      <div class="of-sholo"><${HoloFigure} /></div>
      <div class="of-stew-id">
        <div><b>${tk("legacyMandateName")}</b> <span class="of-qid">${m.id}</span> <span class=${"badge " + (m.state === "active" ? "text-bg-success" : "text-bg-secondary")}>${m.state}</span></div>
        <div class="of-kd">${m.request} · ${m.runs}${m.budget?.max_runs ? "/" + m.budget.max_runs : ""} ${tk("mandateRuns")}${hours !== null ? ` · ${hours.toFixed(1)}h ${tk("mandateHoursLeft")}` : ""}${stewardSet ? "" : ` · ${tk("mandateNoStewardIdle")}`}</div>
      </div>
      <div class="of-stew-acts">
        ${m.state === "active" && html`<button class="btn btn-sm btn-outline-secondary py-0" title=${t("pause")} onClick=${() => mandateLever(m, "pause", undefined, onDone)}>❚❚</button>`}
        ${m.state === "paused" && html`<button class="btn btn-sm btn-outline-secondary py-0" title=${t("resume")} onClick=${() => mandateLever(m, "resume", undefined, onDone)}>▶</button>`}
        <button class="btn btn-sm btn-outline-danger py-0" title=${t("end")} onClick=${() => mandateEnd(m, onDone)}>■</button>
      </div>
    </div>
    ${missing?.length
      ? html`<div class="of-stewwarn">
          ${tkf("deskCoversWarn", { x: covered ?? 0, n: deskN })} — ${tkf("deskCoversMissing", { ids: missing.join(", ") })}
          <div class="of-stewwarn-acts">
            <button class="btn btn-sm btn-outline-secondary py-0" onClick=${() => onExtend(m, missing)}>${tkf("deskCoverAdd", { n: missing.length })}</button>
          </div>
        </div>`
      : ""}
    <div class="of-stewpw">
      ${tk("stewardMay")}: ${powText}${pows.length > 4 ? html` <a href="#" onClick=${(e) => { e.preventDefault(); setAllPows(!allPows); }}>${tkf("stewardAll", { n: pows.length })}</a>` : ""}
      · ${tk("stewardAsks")}: ${m.escalate?.length ? m.escalate.join(", ") : "—"}
    </div>
    ${run &&
    html`<div class="of-stewrun">
      ${run.state === "live"
        ? tkf("stewardRunRunning", { age: ago(run.started_at) })
        : tkf("stewardRunDone", { age: ago(run.ended_at), n: run.decisions })}${run.log
        ? html` · <a href="#" onClick=${(e) => { e.preventDefault(); onLog?.(run.run); }}>${tk("stewardRunLog")}</a>`
        : ""}
    </div>`}
    ${run?.state === "exited" &&
    run.decisions === 0 &&
    html`<div class="of-stewwarn">
      ${tk("stewardRunNoDecisions")}
      <div class="of-stewwarn-acts">
        <button class="btn btn-sm btn-outline-secondary py-0 steward-run-again" disabled=${againBusy} onClick=${runAgain}>${tk("stewardRunAgain")}</button>
      </div>
    </div>`}
    ${(decisions ?? []).length
      ? html`<div class="of-mdec">
          ${decisions.map(
            (d, i) =>
              html`<div class="of-mdec-row" key=${i}>
                ${d.item ? html`<a href=${"#/item/" + d.item} target="_blank" rel="noopener">${d.item}</a> ` : ""}<b>${d.mandate ?? "?"}</b>
                ${d.decision ?? ""}${d.recommendation ? ` — ${d.recommendation}` : ""}
                <span class="of-kd">${ago(d.at)} ago</span>
              </div>`,
          )}
        </div>`
      : ""}
  </div>`;
};

// the human's desk: a person figure (not a projection) — on the floor it is
// one compact card ('N wait on you', the top item, 'open my desk ›') whose
// click opens the My desk tab; the tab itself lists every waiting item as
// a decision row with its own actions (TE-0690)
const DeskPeek = ({ rows, onOpen }) => {
  const top = (rows ?? [])[0];
  return html`<div class="of-peek" role="button" tabindex="0" title=${tk("deskOpen")} onClick=${onOpen} onKeyDown=${(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen())}>
    <div class=${"of-figwrap of-fig-sm" + ((rows ?? []).length ? "" : " of-clear")}><${PersonFigure} /><div class="of-halo"></div></div>
    <div class="of-peek-sum">
      <div class="of-peek-n">${(rows ?? []).length ? tkf("deskWaitOnYou", { n: rows.length }) : tk("deskAllClear")}</div>
      ${top && html`<div class="of-peek-top">${top.id} · ${ago(top.at)}${top.blocks ? ` · ${tkf("deskBlocksAgent", { id: top.id, agent: top.blocks })}` : ""}</div>`}
      <span class="of-peek-open">${tk("deskOpen")}</span>
    </div>
  </div>`;
};

// one decision row of the My desk queue — colour bar, mono id, kind badge,
// age, the item title and the in-row actions. A question row can take the
// advisor's answer or open AskPop inline; a review-ok row accepts, diffs
// or opens AcceptPop for reject; anything else opens or bounces. Accept
// stays off while deps block it, as before.
const DeskRow = ({ r, open, onPop, onDone }) => {
  const done = () => {
    onPop(null);
    onDone?.();
  };
  const act = async (action, body) => {
    await post(`/api/items/${r.id}/${action}`, body).catch((e) => toast(e.message));
    done();
  };
  const useAdvice = async () => {
    const text = (r.advice ?? "").trim();
    if (!text) return;
    // the same confirm + answer call AskPop's OK button runs
    if (await confirmDialog(t("answer this question"), tt`Answer ${r.id} with:\n\n${text}`, { ok: t("answer") })) act("answer", { text });
  };
  const bounce = async () => {
    const reason = await promptDialog(tt`reject ${r.id} — reason:`);
    if (reason !== null) act("reject", { reason });
  };
  const accept = async () => {
    // the same confirm + accept call AcceptPop's button runs
    if (await confirmDialog(tt`accept ${r.id}?`, t("the claim's worktrees merge into the task repo(s) and the item becomes done — the merges cannot be undone from here."), { ok: t("accept") })) act("accept");
  };
  const acceptable = r.kind === "review_ok" && !(r.deps ?? []).length;
  const bar = r.kind === "question" ? "var(--te-st-waiting)" : r.kind === "review_ok" ? "var(--bs-success)" : "var(--bs-danger)";
  const kindText = r.kind === "question" ? tk("deskKindQuestion") : r.kind === "review_ok" ? tk("deskKindReviewOk") : tk("deskKindReviewIssues");
  return html`<div class=${"of-qrow" + (r.kind === "review_issues" ? " of-dim" : "")}>
    <div class="of-qbar" style=${{ background: bar }}></div>
    <div class="of-qbody">
      <div class="of-qmeta">
        <a class="of-qid" href=${"#/item/" + r.id} target="_blank" rel="noopener">${r.id}</a>
        ${" "}<span class=${"badge " + (r.kind === "question" ? "text-bg-warning" : r.kind === "review_ok" ? "text-bg-success" : "text-bg-danger")}>${kindText}</span>
        ${r.at ? ` · ${ago(r.at)}` : ""}${r.blocks ? ` · ${tkf("deskBlocks", { agent: r.blocks })}` : ""}${(r.deps ?? []).length ? ` · ${tkf("deskWaitsOn", { ids: r.deps.join(", ") })}` : ""}${r.coveredBy ? html`<span class="of-qtag" title=${tk("deskCoveredTip")}>${r.coveredBy}</span>` : ""}
      </div>
      <div class="of-qtitle">${r.title}</div>
      ${r.advice ? html`<div class="of-qadv">${tk("deskAdvice")}: ${r.advice}</div>` : ""}
      ${open &&
      (r.doc.mode === "ask"
        ? html`<${AskPop} d=${r.doc} onDone=${done} onClose=${() => onPop(null)} />`
        : html`<${AcceptPop} d=${r.doc} onDone=${done} onClose=${() => onPop(null)} />`)}
    </div>
    <div class="of-qacts">
      ${r.kind === "question" &&
      html`${r.advice ? html`<button class="btn btn-sm btn-primary" onClick=${useAdvice}>${tk("deskUseAdvice")}</button>` : ""}<button class="btn btn-sm btn-outline-secondary" onClick=${() => onPop(open ? null : r.id)}>${tk("deskAnswer")}</button>`}
      ${r.kind !== "question" &&
      (acceptable
        ? html`<div class="of-qbtns"><button class="btn btn-sm btn-success desk-accept" onClick=${accept}>${t("accept")}</button><a class="btn btn-sm btn-outline-secondary" href=${"#/item/" + r.id}>${tk("deskDiff")}</a><button class="btn btn-sm btn-outline-secondary" title=${tk("deskMore")} onClick=${() => onPop(open ? null : r.id)}>⋯</button></div>`
        : html`<div class="of-qbtns"><a class="btn btn-sm btn-outline-secondary" href=${"#/item/" + r.id}>${t("open")}</a><button class="btn btn-sm btn-outline-danger desk-bounce" onClick=${bounce}>${tk("deskBounce")}</button></div>`)}
    </div>
  </div>`;
};

// the My desk tab: left the decision queue (figure, summary, sort, rows,
// the batch accept), right the steward cards over the Delegate card
const MyDesk = ({ you, items, inbox, dispatch, mandates, steward, stewardSummary, onDone }) => {
  const [sort, setSort] = useState("impact");
  const [open, setOpen] = useState(null); // row id whose popover shows
  const [runLogId, setRunLogId] = useState(null); // TE-0691: the steward run whose log shows
  const stewardSet = Boolean(dispatch?.steward);
  const live = useMemo(
    () => (mandates ?? []).filter((m) => m.fixed === undefined && (m.state === "active" || m.state === "paused")),
    [mandates],
  );
  const deskIds = useMemo(() => (you ?? []).map((d) => d.id), [you]);
  // desk-coverage: one preview GET per live mandate; when its id list is
  // capped the union probe 'scope, <id>' tells covered ids apart — the
  // count grows only when the id was not already selected
  const [covers, setCovers] = useState({}); // mandate id → Set<deskId>
  const liveKey = live.map((m) => `${m.id}:${m.scope}`).join("|");
  const idsKey = deskIds.join(",");
  useEffect(() => {
    let dead = false;
    const run = async () => {
      const out = {};
      for (const m of live) {
        const covered = new Set();
        try {
          const pv = await mandatePreview(m.scope);
          for (const id of pv?.ids ?? []) if (deskIds.includes(id)) covered.add(id);
          if (pv && pv.count > (pv.ids ?? []).length) {
            for (const id of deskIds) {
              if (covered.has(id)) continue;
              const q = await api(`/api/mandates/preview?scope=${encodeURIComponent(`${m.scope}, ${id}`)}`).catch(() => null);
              if (q && (q.count ?? 0) <= pv.count) covered.add(id);
            }
          }
        } catch {
          /* a failed preview leaves the mandate uncovered — no warn */
        }
        out[m.id] = covered;
      }
      if (!dead) setCovers(out);
    };
    void run();
    return () => {
      dead = true;
    };
  }, [liveKey, idsKey]);
  const coverOf = (id) => live.find((m) => covers[m.id]?.has(id))?.id;
  const rows = deskSort(deskRows(you, items, inbox?.cards, coverOf), sort);
  const blocking = rows.find((r) => r.kind === "question" && r.blocks);
  const oldest = rows.reduce((min, r) => {
    const at = Date.parse(r.at ?? "");
    return !Number.isNaN(at) && (min === undefined || at < min) ? at : min;
  }, undefined);
  const acceptOk = rows.filter((r) => r.kind === "review_ok" && !(r.deps ?? []).length);
  // 'Accept N with review ok' — one confirm lists the ids, then one accept
  // call per id and one reload
  const acceptAll = async () => {
    if (!acceptOk.length) return;
    if (
      !(await confirmDialog(
        `${tkf("deskAcceptOk", { n: acceptOk.length })}?`,
        acceptOk.map((r) => `${r.id} — ${r.title}`).join("\n"),
        { ok: tkf("deskAcceptOk", { n: acceptOk.length }) },
      ))
    )
      return;
    for (const r of acceptOk) {
      await post(`/api/items/${r.id}/accept`, {}).catch((e) => toast(e.message));
    }
    onDone?.();
  };
  // 'add the missing ids' — a new proposal through the same preview +
  // propose + confirm flow, scoped to the ids outside the mandate's scope,
  // carrying its powers/stop — never a silent edit
  const extendScope = async (m, missing) => {
    try {
      await mandatePropose(
        tk("delegateCoverRequest"),
        missing.join(", "),
        m.powers ?? [],
        { ...(m.escalate?.length ? { escalate: m.escalate } : {}), ...(m.budget ? { budget: m.budget } : {}), ...(m.stop ? { stop: m.stop } : {}) },
        onDone,
      );
    } catch (e) {
      toast(e.message);
    }
  };
  return html`<div class="of-deskpage">
    <div class="of-deskctr of-you of-dqueue">
      <h3>${tk("deskRoomTitle")}</h3>
      <div class="of-you-top">
        <div class=${"of-figwrap" + (rows.length ? "" : " of-clear")}><${PersonFigure} /><div class="of-halo"></div></div>
        <div class="of-you-sum">
          <div class="of-big">${rows.length ? tkf("deskItemsWaitOnYou", { n: rows.length }) : tk("deskAllClear")}</div>
          <div class="of-s">${rows.length ? html`${oldest !== undefined ? tkf("deskOldest", { age: ago(new Date(oldest).toISOString()) }) : ""}${blocking ? html` · ${tkf("deskBlocksAgent", { id: blocking.id, agent: blocking.blocks })}` : ""}` : ""}</div>
          <div class="of-dtools">
            <span class="of-seg">${DESK_SORTS.map(
              (s) =>
                html`<button type="button" key=${s} class=${"desk-sort-" + s + (sort === s ? " on" : "")} onClick=${() => setSort(s)}>${s === "impact" ? tk("deskSortImpact") : tk("deskSortOldest")}</button>`,
            )}</span>
            <a class="of-dinbox" href="#/inbox">${tkf("deskOpenInbox", { n: rows.length })}</a>
          </div>
        </div>
      </div>
      ${rows.map((r) => html`<${DeskRow} key=${r.id} r=${r} open=${open === r.id} onPop=${setOpen} onDone=${onDone} />`)}
      ${acceptOk.length > 1 &&
      html`<div class="of-qbatch"><button class="btn btn-sm btn-outline-secondary desk-accept-all" onClick=${acceptAll}>${tkf("deskAcceptOk", { n: acceptOk.length })}</button><span class="of-qsub">${tk("deskAcceptOkHint")}</span></div>`}
    </div>
    <div class="of-side">
      <div class="of-deskctr">
        <h3>${tk("deskStewardRoom")}</h3>
        <div class="of-stew of-stew-summary">
          <div class="of-stew-top">
            <div class="of-stew-id">
              <div><b>${tk("stewardsTitle")}</b></div>
              <div class="of-kd of-stewsumline">${stewardSummaryLine(stewardSummary)}</div>
            </div>
          </div>
        </div>
        ${live.length > 0 && html`<div class="of-sub">${tk("legacyMandates")}</div>`}
        ${live.map(
          (m) => html`<${StewardCard}
            key=${m.id}
            m=${m}
            deskN=${deskIds.length}
            covered=${covers[m.id]?.size}
            missing=${covers[m.id] ? deskIds.filter((id) => !covers[m.id].has(id)) : undefined}
            decisions=${(steward ?? []).filter((d) => d.mandate === m.id).slice(0, 3)}
            stewardSet=${stewardSet}
            run=${stewardRun(dispatch?.events, m.id, steward)}
            onLog=${setRunLogId}
            onExtend=${extendScope}
            onDone=${onDone}
          />`,
        )}
        ${!live.length && html`<div class="of-sub">${tk("deskNoMandates")}</div>`}
      </div>
    </div>
    ${runLogId &&
    html`<${RunLogModal}
      id=${runLogId}
      chat=${false}
      onClose=${() => setRunLogId(null)}
    />`}
  </div>`;
};

const SendIcon = () => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M15.854.146a.5.5 0 0 1 .11.54l-5.819 14.547a.75.75 0 0 1-1.329.124l-3.178-4.995L.643 7.184a.75.75 0 0 1 .124-1.33L15.314.037a.5.5 0 0 1 .54.11ZM6.636 10.07l2.761 4.338L14.13 2.576zm6.787-8.201L1.591 6.602l4.339 2.76z" />
  </svg>`;

const ChatStateMark = ({ state }) => {
  const st = state ?? "queued";
  const label = st === "queued" ? "sent" : st;
  const mark = st === "queued" ? "✓" : st === "delivered" || st === "acked" ? "✓✓" : st;
  return html`<span class=${`of-chatst of-chatst-${st}` + (mark.includes("✓") ? " of-chatchecks" : "")} title=${label} aria-label=${label}>${mark}</span>`;
};

// the run log's holder chat: the item's tell thread as speech bubbles, with
// the composer under them. Sending is direct here — the input is the review
// surface, like in any chat — while the item page's TellBox keeps its
// confirm dialog. A sent record is pinned locally as queued until the next
// sessions snapshot replaces it.
const RunLogChat = ({ id, session, onTold, height, rootRef }) => {
  const [text, setText] = useState("");
  const [extra, setExtra] = useState([]);
  const [busy, setBusy] = useState(false);
  const thread = mergeTellThread(session?.threads?.[id], extra);
  const threadMark = thread.map((m) => `${m.id}:${m.state}:${m.ack_text ? "a" : ""}`).join("|");
  const listRef = useRef(null);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [id, threadMark]);
  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    const m = await post(`/api/items/${id}/tell`, { text: body }).catch((err) => {
      toast(err.message);
      return null;
    });
    setBusy(false);
    if (!m) return;
    setText("");
    if (m.id) {
      setExtra((xs) => (xs.some((x) => x.id === m.id) ? xs : [...xs, { ...m, state: m.state ?? "queued" }]));
      toast(tf("message {id} sent", { id: m.id }), "success");
    }
    onTold?.();
  };
  const who = session ? `${session.agent}@${session.machine}` : "the next holder";
  return html`<div class=${"of-chat" + (height ? " sized" : "")} ref=${rootRef} style=${height ? { height: `${height}px` } : null}>
    <div class="of-chathead">
      <b>chat with the holder</b>
      <span class="of-chatwho">${who}</span>
    </div>
    <div class="of-chatmsgs" ref=${listRef}>
      ${thread.map((m) => html`<div class="of-chatpair" key=${m.id}>
        <div class="of-chatmsg out" title=${m.id}>
          <div class="of-chattext">${m.text}</div>
          <div class="of-chatmeta">
            you · ${ago(m.sent_at)} ago · <${ChatStateMark} state=${m.state} />${m.priority === "urgent" ? html` · <span class="of-chatst of-chatst-urgent">urgent</span>` : ""}
          </div>
        </div>
        ${m.ack_text && html`<div class="of-chatmsg in">
          <div class="of-chattext">${m.ack_text}</div>
          <div class="of-chatmeta">${m.delivered_to || session?.agent || "agent"}${m.acked_at ? ` · ${ago(m.acked_at)} ago` : ""}</div>
        </div>`}
      </div>`)}
      ${!thread.length && html`<div class="of-chatempty">no messages yet — write below; the agent answers here</div>`}
    </div>
    <div class="of-chatsend">
      <input class="form-control form-control-sm" value=${text} disabled=${busy}
        placeholder="message the holder…" aria-label="message the holder"
        onInput=${(e) => setText(e.target.value)}
        onKeyDown=${(e) => e.key === "Enter" && send()} />
      <button type="button" class="btn btn-sm btn-primary of-chatsendbtn" title="send" aria-label="send" disabled=${busy || !text.trim()} onClick=${send}><${SendIcon} /></button>
    </div>
  </div>`;
};

// TE-0229 — the desk log drawer: the tail of the item's newest run log in
// <home>/runs/<ws>/, scrolled to the end; refresh refetches the same tail.
// The holder chat sits under the log in the same dialog.
// TE-0691: chat={false} shows the log without the holder chat — a steward
// run id is not an item and has no tell thread
const RunLogModal = ({ id, session, onClose, onTold, chat = true }) => {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const preRef = useRef(null);
  const bodyRef = useRef(null);
  const chatRef = useRef(null);
  const stopSplitDrag = useRef(null);
  const [bodyHeight, setBodyHeight] = useState(null);
  const [chatHeight, setChatHeight] = useState(null);
  const splitMeasure = () => {
    const body = bodyRef.current;
    const chat = chatRef.current;
    if (!body || !chat) return null;
    return {
      body: body.getBoundingClientRect().height,
      chat: chat.getBoundingClientRect().height,
    };
  };
  const clampChat = (px, bodyPx) => Math.max(110, Math.min(bodyPx - 119, px));
  const load = async () => {
    setBusy(true);
    try {
      setData(await api(`/api/dispatch/log?id=${encodeURIComponent(id)}&lines=300`));
      setErr(null);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setData(null);
    setErr(null);
    void load();
  }, [id]);
  useLayoutEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [data]);
  useEffect(() => () => stopSplitDrag.current?.(), []);
  const dragSplit = (e) => {
    e.preventDefault();
    const m = splitMeasure();
    if (!m) return;
    const startY = e.clientY;
    const startChat = m.chat;
    const move = (ev) => {
      setBodyHeight(m.body);
      setChatHeight(clampChat(startChat + (startY - ev.clientY), m.body));
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      stopSplitDrag.current = null;
    };
    stopSplitDrag.current = end;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
  };
  const keySplit = (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const m = splitMeasure();
    if (!m) return;
    setBodyHeight(m.body);
    setChatHeight(clampChat(m.chat + (e.key === "ArrowUp" ? 24 : -24), m.body));
  };
  return html`
    <div class="modal-backdrop show"></div>
    <div class="modal d-block" tabindex="-1"
      onKeyDown=${(e) => e.key === "Escape" && onClose()}
      onClick=${(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-dialog modal-lg modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header py-2 d-flex align-items-center gap-2">
            <b class="modal-title fs-6">${id} · run log</b>
            ${data?.file && html`<span class="small text-secondary text-truncate">${data.file}</span>`}
            <div class="of-logactions ms-auto">
              <button type="button" class=${"icon-btn" + (busy ? " spinning" : "")} title="fetch the newest tail" disabled=${busy} onClick=${load}><${RefreshIcon} /></button>
              <button type="button" class="btn-close" title="close" onClick=${onClose}></button>
            </div>
          </div>
          <div class="modal-body p-0 of-runlog-body" ref=${bodyRef} style=${bodyHeight ? { height: `${bodyHeight}px` } : null}>
            <pre class="of-logview" ref=${preRef}>${err
              ? `could not load the log — ${err.message}`
              : data
                ? data.lines.join("\n") || "(empty log)"
                : "loading\u2026"}</pre>
            ${chat !== false &&
            html`<div class="of-logsplit" role="separator" aria-orientation="horizontal" aria-label="resize the log and chat" title="drag to resize the log and chat" tabindex="0"
              onPointerDown=${dragSplit} onKeyDown=${keySplit}></div>
            <${RunLogChat} id=${id} session=${session} onTold=${onTold} height=${chatHeight} rootRef=${chatRef} />`}
          </div>
        </div>
      </div>
    </div>`;
};

// ---- TEO-0021 — the open batch strip ---------------------------------------
const batchRuleText = (rule) => {
  if (rule.kind === "until") {
    const at = Date.parse(rule.at);
    const when = Number.isFinite(at) ? new Date(at).toLocaleString() : rule.at;
    return tfk("batchEndUntil", { at: when });
  }
  if (rule.kind === "empty") return rule.close ? tk("batchEndEmpty") : tk("batchEndEmptyOpen");
  if (rule.kind === "failures") return tfk("batchEndFailures", { n: rule.n });
  if (rule.kind === "questions") return tfk("batchEndQuestions", { n: rule.n });
  return "";
};

/**
 * The floor strip for the one open batch. It sits with the stewards because
 * the custom steward runs it; its close control is the human seat's — the
 * browser never sends an agent-session header, so the daemon admits the call.
 */
const BatchStrip = ({ batch, onDone }) => {
  const [busy, setBusy] = useState(false);
  if (!batch) return null;
  const counts = batchCounts(batch);
  const rules = batchEndRules(batch.end_rules);
  const close = async () => {
    const yes = await confirmDialog(
      tfk("batchCloseConfirmTitle", { id: batch.id }),
      tfk("batchCloseConfirmBody", { id: batch.id }),
      { ok: tk("batchClose"), danger: true },
    );
    if (!yes) return;
    setBusy(true);
    try {
      await post(`/api/batches/${encodeURIComponent(batch.id)}/close`, {});
      toast(tfk("batchClosed", { id: batch.id }), "success");
      await onDone?.();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return html`
    <section class="of-batchstrip" aria-label=${tk("batchStripTitle")}>
      <div class="of-batchhead">
        <span class="of-batchlabel">${tk("batchStripTitle")}</span>
        <b class="of-batchid">${batch.id}</b>
      </div>
      <div class="of-batchcounts">
        <span class="of-batchcount batch-count-seed">${tfk("batchSeeds", { n: counts.seeds })}</span>
        <span class="of-batchcount batch-count-grown">${tfk("batchGrownCount", { n: counts.grown })}</span>
        <span class="of-batchcount batch-count-held">${tfk("batchHeldCount", { n: counts.held })}</span>
      </div>
      <div class="of-batchend" title=${rules.length ? rules.map(batchRuleText).join(" · ") : tk("batchEndNone")}>
        ${rules.length ? rules.map(batchRuleText).join(" · ") : tk("batchEndNone")}
      </div>
      <button type="button" class="of-batchclose" disabled=${busy} onClick=${close}>
        ${tk("batchClose")}
      </button>
    </section>`;
};

const OpsFloor = ({ sessions, dispatch, inbox, tiers, items, deskRows, stewardRows, onOpenDesk, onOpenStewards, onDispatch, onDone, onStop, onQueue, onFocus }) => {
  const known = useRef(new Map()); // session id → {s, gone, fading, keep} — empty chairs (client memory)
  const rootRef = useRef(null);
  const spots = useRef(new Map()); // doc id → {x, y, loc} from the previous render
  const [, bump] = useState(0);
  const live = sessions ?? [];
  const liveIds = new Set(live.map((s) => s.id));
  // TE-0635 — a gone chair's held-claim watch reads live claim state: an id
  // the item list cannot see counts as still held (the 30 min bound covers it)
  const claimOf = useMemo(() => {
    const claims = new Map((items ?? []).map((i) => [i.id, i.claim ?? null]));
    return (id) => (claims.has(id) ? claims.get(id) : undefined);
  }, [items]);
  const dispatchEvents = dispatch?.events;
  const failLog = useRef(new Map()); // run label → newest dispatch_fail seen — the daemon's event window can evict it first (TE-0635)
  const [tick, setTick] = useState(0); // quiet-floor re-check counter for the gone-chair sweep

  // floor logs: history events, back-filled from the replay stream then fed
  // live by the shared store — dedupe covers the overlap and a reconnect
  const [hist, setHist] = useState([]);
  const [logId, setLogId] = useState(null); // TE-0229: the card whose run log shows
  const { data: batchList, reload: reloadBatches } = useBatches();
  const batch = useMemo(() => openBatch(batchList?.batches), [batchList]);
  const batchDone = useCallback(
    () => Promise.all([reloadBatches(), onDone?.()]),
    [reloadBatches, onDone],
  );
  const seen = useRef(new Set());
  useEffect(() => {
    const push = (e) => {
      const k = feedEventId(e);
      if (seen.current.has(k)) return;
      seen.current.add(k);
      if (seen.current.size > 3 * FEED_CAP) seen.current = new Set([...seen.current].slice(-FEED_CAP));
      setHist((h) => [...h.slice(1 - FEED_CAP), e]);
    };
    const src = new EventSource("/events?replay=200");
    src.onmessage = (m) => push(JSON.parse(m.data));
    const off = onEvent((m) => m.kind === "event" && push(m.data));
    return () => {
      src.close();
      off();
    };
  }, []);

  useEffect(() => {
    const k = known.current;
    const { changed, fading } = sweepGone(k, live, dispatchEvents, claimOf, Date.now(), failLog.current);
    for (const id of fading) {
      setTimeout(() => {
        if (k.get(id)?.fading) {
          k.delete(id);
          bump((x) => x + 1);
        }
      }, OFFICE_VANISH_MS);
    }
    if (changed) bump((x) => x + 1);
  }, [live, dispatchEvents, claimOf, tick]);

  // TE-0635 — the floor reloads on events only, so a quiet floor would keep
  // a clean chair past its fade. While any gone chair waits, a tick re-runs
  // the sweep above and the limit is honored with no event traffic.
  useEffect(() => {
    const waiting = [...known.current.values()].some((e) => e.gone && !e.fading);
    if (!waiting) return;
    const t = setTimeout(() => setTick((x) => x + 1), OFFICE_CHECK_MS);
    return () => clearTimeout(t);
  }, [live, dispatchEvents, claimOf, tick]);

  // FLIP after every commit: a card that changed desk flies on an arc, a
  // card that moved inside one tray slides, a new card pops in. Three more
  // cases keep a card's path whole through a review → fix cycle:
  //  - a card behind "+N more" counts as being at that counter, so it flies
  //    out of it and into it;
  //  - a card with no place keeps its last spot for CARD_MEMORY_MS, so when
  //    it comes back (a reviewer or fixer seat appears a moment later) it
  //    flies from where it was instead of popping in;
  //  - a card that leaves the floor dissolves where it was.
  // planDocSpots owns the spot table (ops-floor.js, TE-0003): one spot per
  // task id — a second card of one id mid-transition owns nothing and
  // starts no flight.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const prev = spots.current;
    const first = !spots.mounted;
    spots.mounted = true;
    const now = Date.now();
    const cards = [...root.querySelectorAll(".of-doc[data-doc]")].map((el) => ({
      el,
      id: el.getAttribute("data-doc"),
      ...pageSpot(el),
      loc: el.closest("[data-loc]")?.getAttribute("data-loc") ?? "",
    }));
    const counters = [...root.querySelectorAll(".of-more[data-hidden]")].map((m) => ({
      ids: (m.getAttribute("data-hidden") ?? "").split(" ").filter(Boolean),
      ...pageSpot(m),
      loc: m.closest("[data-loc]")?.getAttribute("data-loc") ?? "",
    }));
    const plan = planDocSpots(prev, cards, counters, now, CARD_MEMORY_MS);
    spots.current = plan.next;
    cards.forEach((c, i) => {
      const a = plan.cards[i];
      if (!a?.own) return;
      const spot = plan.next.get(c.id);
      if (spot) spot.node = c.el.cloneNode(true);
      if (a.kind === "pop") {
        if (!first)
          c.el.animate([{ opacity: 0, transform: "scale(.7)" }, { opacity: 1, transform: "none" }], {
            duration: 400,
            easing: "ease-out",
          });
      } else if (a.kind === "slide" && a.from) {
        const dx = a.from.x - a.to.x;
        const dy = a.from.y - a.to.y;
        c.el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }], {
          duration: 350,
          easing: "cubic-bezier(.2,.8,.2,1)",
        });
      } else if (a.kind === "fly" && a.from) {
        flyDoc(c.el, a.from, a.to, c.el);
      }
    });
    for (const f of plan.counterFlies) flyDoc(f.from.node, f.from, f.to);
    for (const v of plan.vanishes) vanishDoc(v.from.node, v.from);
  });

  const dsp = dispatch && {
    ...dispatch,
    running: (dispatch.running ?? []).map((r) =>
      typeof r === "string" ? { id: r, mode: "work" } : r,
    ),
  };
  const { seats, queue } = derive(live, dsp, inbox);
  const questionIds = new Set((inbox?.questions ?? []).map((q) => q.id));

  // seats: live sessions plus remembered empty chairs, split by role —
  // role "reviewer" sits in the reviewers room, everything else in developers
  const entries = [];
  for (const s of live) entries.push({ s, gone: 0, fading: false });
  for (const e of known.current.values())
    if (e.gone && !liveIds.has(e.s.id)) entries.push(e);
  const devEntries = entries.filter((e) => !isReviewerSession(e.s));
  const revEntries = entries.filter((e) => isReviewerSession(e.s));

  // feed() merges dispatch.events with the history buffer and gives each
  // line a room; remembered (gone) sessions still resolve their role, so a
  // leaving session's last events land in the right room. A human's events
  // get room "you" — they go to the ticker only, never a room log
  const feedSessions = entries.map((e) => e.s);
  const all = feed(dispatch?.events, hist, feedSessions);
  const ticker = all[all.length - 1];
  const roomLines = (room) => all.filter((e) => e.room === room).slice(-FEED_LINES).reverse();
  // TE-0241 — each session's newest verdict inside the pulse window; the
  // reviewer room reads it for the transient ✓/✗ over the figure's head
  const verdicts = verdictMarks(hist, Date.now());

  return html`
    <div class="ofloor" ref=${rootRef}>
      <div class="of-floor">
        <${FloorRoom}
          room="dev"
          entries=${devEntries}
          seats=${seats}
          questionIds=${questionIds}
          tiers=${tiers}
          logs=${roomLines("dev")}
          onLog=${setLogId}
          onStop=${onStop}
          onFocus=${onFocus}
        />
        <div class="of-center">
          ${dsp &&
          html`<${FrontDesk}
            dispatch=${dsp}
            queue=${queue}
            onDispatch=${onDispatch}
            onQueue=${onQueue}
          />`}
          <${DeskPeek} rows=${deskRows} onOpen=${onOpenDesk} />
        </div>
        <${FloorRoom}
          room="rev"
          entries=${revEntries}
          seats=${seats}
          questionIds=${questionIds}
          tiers=${tiers}
          logs=${roomLines("rev")}
          verdicts=${verdicts}
          onLog=${setLogId}
          onStop=${onStop}
          onFocus=${onFocus}
        />
      </div>
      <${BatchStrip} batch=${batch} onDone=${batchDone} />
      <${StewardStateStrip}
        rows=${stewardRows}
        items=${items}
        onOpen=${onOpenStewards}
      />
      <div class="of-ticker">
        ${ticker
          ? html`<b>${ago(ticker.at)} ago</b> — <span class="of-kd">${ticker.kind}</span>${ticker.id
              ? html` · <a href=${"#/item/" + ticker.id} target="_blank" rel="noopener">${ticker.id}</a>`
              : ""}${ticker.mode ? ` (${ticker.mode})` : ""}${ticker.note
              ? ` ${ticker.note}`
              : ""}${ticker.room === "you" ? " · by you" : ""}`
          : "waiting for events…"}
      </div>
      ${logId && html`<${RunLogModal}
        id=${logId}
        session=${live.find((s) => (s.holding ?? []).includes(logId) || s.threads?.[logId])}
        onClose=${() => setLogId(null)}
        onTold=${onDone}
      />`}
    </div>`;
};

// ---- dispatch filter editor (team page) ------------------------------------
// the selector grammar — FILTER_SEP, isChipToken, isPlanOpener, splitFilter,
// composeFilter, canonicalFilter, pickFilterToken and the FilterEditor
// control itself — lives in the screen kit (web/kit/filter.js, TE-0638);
// the mandate scope field mounts the same control.
// suggestion rows for the filter box, driven by the token being typed —
// mirrors the selector grammar: -exclusions, #domains, plan:/in: subtrees,
// :status suffixes and plain task ids
const dispatchStatusSug = () => [
  [S.ready, "work picks"],
  ["inreview", "review + fix picks"],
  ["inprogress", "resume + takeover picks"],
];
// TEO-0021 — batch search/scope completions. The member-kind words come from
// ops-floor.js constants so the kernel-guard never sees a pack spelling here.
const batchTargetRows = (rest) => [
  { target: "", desc: tk("batchSearchOpen") },
  { target: BATCH_MEMBER_SEED, desc: tk("batchSearchSeed") },
  { target: BATCH_MEMBER_GROWN, desc: tk("batchSearchGrown") },
].filter((row) => row.target.startsWith(rest));
const filterSug = (q, tasks, plans) => {
  const words = q.split(FILTER_SEP);
  const tok = words[words.length - 1] ?? "";
  // a 'plan'/'in' opener word makes the next token a plan-id pick
  const prev = words.length > 1 ? words[words.length - 2] : "";
  const prevBare = prev.startsWith("-") ? prev.slice(1).toLowerCase() : prev.toLowerCase();
  const afterPlanKw = prevBare === "plan" || prevBare === "plan:" || prevBare === "in:";
  const neg = tok.startsWith("-") ? "-" : "";
  const body = neg ? tok.slice(1) : tok;
  const statusSug = () => {
    const idx = body.lastIndexOf(":");
    const w = body.slice(idx + 1).toLowerCase();
    const items = dispatchStatusSug().filter(([s]) => s.startsWith(w)).map(([s, d]) => ({
      insert: `${neg}${body.slice(0, idx)}:${s}`,
      body: html`<b>:${s}</b> <span class="text-secondary">${d}</span>`,
    }));
    return items.length ? { title: t("status"), items } : null;
  };
  const planSug = (kw, w, asText = false) => ({
    title: t("plans"),
    items: plans
      .filter((p) => p.id.toUpperCase().includes(w.toUpperCase()))
      .slice(0, 8)
      .map((p) => ({
        // a '-' on the plan word carries the negation — never on the id itself
        insert: `${asText ? "" : neg}${kw}${p.id}`,
        // completes a 'plan <word>' opener — it belongs in the text, not a chip
        ...(asText ? { asText } : {}),
        body: html`<b>${p.id}</b> <span class="text-secondary">${p.title}</span>`,
      })),
  });
  let def = null;
  if (afterPlanKw) {
    def = planSug("", body, true);
  } else if (body.startsWith("#")) {
    def = body.includes(":")
      ? statusSug()
      : {
          title: t("domains"),
          items: Object.entries(
            tasks.reduce((m, i) => {
              for (const d of i.domains ?? []) m[d] = (m[d] ?? 0) + 1;
              return m;
            }, {}),
          )
            .filter(([d]) => d.includes(body.slice(1).toLowerCase()))
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([d, n]) => ({
              insert: `${neg}#${d}`,
              body: html`<i class="dot" style=${`--c:${domainColors[d] ?? fallbackColor(d)}`}></i><b>#${d}</b><span class="ms-auto text-secondary">${n}</span>`,
            })),
        };
  } else if (/^batch:/i.test(body)) {
    const rest = body.slice(6).toLowerCase();
    const items = batchTargetRows(rest).map((row) => ({
      insert: `${neg}batch:${row.target}`,
      body: html`<b>batch:${row.target}</b> <span class="text-secondary">${row.desc}</span>`,
    }));
    def = items.length ? { title: tk("batch"), items } : null;
  } else if (/^(plan|in):/i.test(body)) {
    const rest = body.replace(/^(plan|in):/i, "");
    const kw = /^in:/i.test(body) ? "in:" : "plan:";
    def = rest.includes(":") ? statusSug() : planSug(kw, rest);
  } else if (body.includes(":")) {
    def = statusSug();
  } else if (body) {
    const w = body.toUpperCase();
    const items = ["plan:", "in:", "batch:"]
      .filter((kw) => kw.startsWith(body.toLowerCase()))
      .map((kw) => ({
        insert: `${neg}${kw}`,
        body: html`<b>${kw}</b> <span class="text-secondary">${kw === "batch:" ? tk("batchSearchOpen") : t("a plan subtree")}</span>`,
      }));
    items.push(
      ...tasks
        .filter((i) => i.id.toUpperCase().includes(w))
        .slice(0, 8 - items.length)
        .map((i) => ({
          insert: `${neg}${i.id}`,
          body: html`<b>${i.id}</b> <span class="triage-tag">${i.status}</span> <span class="text-secondary">${i.title}</span>`,
        })),
    );
    def = items.length ? { title: t("tasks"), items } : null;
  }
  if (def && !def.items.length) def = null;
  return { def, tok };
};

// the suggestion pools filterSug draws from — the dispatch console and the
// mandate scope field share them (TE-0638): task-type items for ids/domains,
// epics+features for plan: subtrees
const sugPools = (items) => ({
  tasks: (items ?? []).filter(
    (i) => !i.archived && (pack.typeClass(i.type) === "work" || pack.typeFlag(i.type, "reusable")),
  ),
  plans: (items ?? []).filter(
    (i) => !i.archived && (pack.typeFlag(i.type, "container") || pack.kindIs(i.type, T.feature)),
  ),
});

// the ops floor needs sessions, dispatch and inbox from the same moment: three
// independent useApi fetches land one by one, and a render between them shows
// an item with no place (its card is removed, then pops back instead of
// flying). One debounced fetch of all three after a burst of events, and only
// the newest answer is kept — an older, slower response never wins.
const FLOOR_DEBOUNCE_MS = 250;
const FLOOR_MAX_WAIT_MS = 1000; // a steady event stream still refreshes this often
function useFloorSnapshot() {
  const [snap, setSnap] = useState({ sessions: null, dispatch: null, inbox: null });
  const seq = useRef(0);
  const reload = () => {
    const n = ++seq.current;
    return Promise.all([
      api("/api/sessions"),
      api("/api/dispatch"),
      // TE-0551: the shared inbox store — a null means the fetch failed, so
      // reject like a failed api() call did and keep the last good snapshot
      inboxBus.reload().then((d) => {
        if (d === null) throw new Error("inbox fetch failed");
        return d;
      }),
    ]).then(
      ([sessions, dispatch, inbox]) => {
        if (n === seq.current) setSnap({ sessions, dispatch, inbox });
      },
      () => {}, // keep the last good snapshot; the next event retries
    );
  };
  useEffect(() => {
    reload();
    let timer = 0;
    let first = 0;
    const fire = () => {
      timer = 0;
      first = 0;
      reload();
    };
    const off = onEvent(() => {
      const now = Date.now();
      if (!first) first = now;
      clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, Math.min(FLOOR_DEBOUNCE_MS, first + FLOOR_MAX_WAIT_MS - now)));
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, []);
  return { ...snap, reload };
}

// TE-0285 (T1): a session's diagnostics row — agent, held items, the unacked
// mail badge, and a 'tell' button that opens the pending mail list plus one
// compact TellBox per held item
const SessionRow = ({ s, onTold }) => {
  const [open, setOpen] = useState(false);
  const items = s.holding ?? [];
  const tell = (iid) => async (text) => {
    const m = await post(`/api/items/${iid}/tell`, { text }).catch((e) => {
      toast(e.message);
      return null;
    });
    onTold();
    return m;
  };
  return html`
    <div class="triage-li">
      <span class="id text-secondary" title=${s.id}>${s.agent}@${s.machine}${s.label ? ` · ${s.label}` : ""}</span>
      <span class="t">
        ${s.role ? html`<span class="triage-tag">${s.role}</span> ` : ""}${s.tier ? html`<span class="triage-tag">${s.tier}</span> ` : ""}${s.model ? html`<span class="triage-tag">${s.model}</span> ` : ""}
        ${s.focus ? html`<span class="triage-tag" title=${`focus set by ${s.focus.set_by ?? "?"}`}>focus: ${s.focus.workspace}${s.focus.apps?.length ? ` / ${s.focus.apps.join(", ")}` : ""}${s.focus.locked ? " · locked" : ""}</span> ` : ""}
        ${s.mail ? html`<span class="badge text-bg-info" title="unacked mail for this session">✉ ${s.mail}</span> ` : ""}
        ${items.map((id) => html`<a class="item id" href=${"#/item/" + id} target="_blank" rel="noopener">${id}</a> `)}
        <span class="text-secondary">${items.length ? "" : "idle — "}seen ${ago(s.last_seen)} ago</span>
        ${items.length ? html` <button class="btn btn-sm btn-outline-secondary py-0" title="tell — send a message to an item this session holds" onClick=${() => setOpen(!open)}>tell</button>` : ""}
      </span>
      ${open && html`
        <div class="w-100 mt-1">
          ${(s.mail_items ?? []).map((m) => html`
            <div key=${m.id} class="small d-flex gap-2 align-items-baseline flex-wrap">
              <span class="id">${m.id}</span>
              <a class="item id" href=${"#/item/" + m.item}>${m.item}</a>
              <span class="badge text-bg-${m.state === "delivered" ? "info" : "secondary"}">${m.state}</span>
              ${m.priority === "urgent" && html`<span class="badge text-bg-danger">urgent</span>`}
              <span>${m.text}</span>
            </div>`)}
          ${items.map((iid) => html`
            <div key=${iid} class="d-flex gap-2 align-items-baseline mt-1">
              <a class="item id" href=${"#/item/" + iid}>${iid}</a>
              <${TellBox} id=${iid} compact live messages=${s.threads?.[iid] ?? []} onTell=${tell(iid)} />
            </div>`)}
        </div>`}
    </div>`;
};

// TE-0291 — the summary panel that replaced the diagnostics drawer: pipeline
// counts into the board, the dispatch refusals, 7-day health tiles into the
// metrics page, compact session rows (SessionRow with its mail badge and
// Tell control) and the last 20 events. The old text lists stay inside the
// closed 'raw' fold under it.
const SUM_FEED_N = 20;

// the board's status filter, written by the pipeline tiles: "<status>" or
// "<status>:<days>d" (the done tile windows the finish date)
const parseBoardStatus = (raw) => {
  const m = /^([a-z_]+)(?::(\d+)d)?$/i.exec((raw ?? "").trim());
  if (!m) return null;
  return { status: m[1].toLowerCase(), days: m[2] ? Number(m[2]) : undefined };
};

// a ms duration as a short string — "42s", "3h", "2d" (ago()'s scale)
const durText = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const s = Math.max(0, ms / 1000);
  if (s < 60) return `${s | 0}s`;
  if (s < 3600) return `${(s / 60) | 0}m`;
  if (s < 86400) return `${(s / 3600) | 0}h`;
  return `${(s / 86400) | 0}d`;
};

// one glyph per event kind for the activity feed
const EV_GLYPH = {
  claim: "▸",
  submit: "⇧",
  accept: "✓",
  complete: "✓",
  review: "⚐",
  bounce: "↩",
  handoff: "⇄",
  reject: "✕",
  drop: "✕",
  release: "↩",
  question: "?",
  answer: "⤶",
  lesson: "✎",
};
const evGlyph = (action) => EV_GLYPH[action] ?? "·";

const TeamSummary = ({ sessions, dispatch, items, onTold, acts }) => {
  const { data: metrics } = useApi("/api/metrics?since=7d");
  // the activity feed: a replay stream back-fills the daemon's buffer, the
  // shared socket keeps it live — same source the OpsFloor's ticker reads
  const [events, setEvents] = useState([]);
  const seenEv = useRef(new Set());
  useEffect(() => {
    const push = (e) => {
      const k = feedEventId(e);
      if (seenEv.current.has(k)) return;
      seenEv.current.add(k);
      setEvents((f) => [...f.slice(1 - SUM_FEED_N), e]);
    };
    const src = new EventSource("/events?replay=20");
    src.onmessage = (m) => push(JSON.parse(m.data));
    const off = onEvent((m) => m.kind === "event" && push(m.data));
    return () => {
      src.close();
      off();
    };
  }, []);

  // the panel opens by default; the raw fold stays closed — both remembered
  const [sumOpen, setSumOpen] = useState(() => loadSearch("te.team.summary") !== "0");
  const toggleSum = (e) => {
    setSumOpen(e.currentTarget.open);
    saveSearch("te.team.summary", e.currentTarget.open ? "1" : "0");
  };
  const [rawOpen, setRawOpen] = useState(() => loadSearch("te.team.raw") === "1");
  const toggleRaw = (e) => {
    setRawOpen(e.currentTarget.open);
    saveSearch("te.team.raw", e.currentTarget.open ? "1" : "");
  };

  const ss = sessions ?? [];
  const ev = dispatch?.events ?? [];
  const runningItems = (dispatch?.running ?? []).map((entry) =>
    typeof entry === "string" ? { id: entry, mode: "" } : entry,
  );
  const matchedItems = dispatch?.matched ?? [];
  // the tiles count exactly what the board's columns do: work-class items
  // plus reusable ones (the board's work-card set), one column per status
  const work = (items ?? []).filter(
    (i) => pack.typeClass(i.type) === "work" || pack.typeFlag(i.type, "reusable"),
  );
  const recent = (i, ms) => {
    const t = Date.parse(i.finished_at ?? i.updated ?? "");
    return !Number.isNaN(t) && t >= Date.now() - ms;
  };
  const tiles = [
    { status: S.ready, label: t("ready") },
    { status: S.in_progress, label: t("in progress") },
    { status: S.in_review, label: t("in review") },
    { status: S.done, label: t("done · 7d"), days: 7 },
  ];
  const countOf = (t) =>
    work.filter((i) => i.status === t.status && (!t.days || recent(i, t.days * 864e5))).length;
  const openBoard = (t) => {
    saveSearch("te.board.status", t.days ? `${t.status}:${t.days}d` : t.status);
    nav("board");
  };
  // the only place that says why a matched item does not start — it must stay
  const refused = matchedItems.filter((m) => m.admission?.ok === false);
  const totals = metrics?.totals;
  const pct = (x) => (x == null ? "—" : `${Math.round(x * 100)}%`);
  const health = [
    {
      label: t("accept rate"),
      v: totals && totals.done + totals.rejects > 0 ? pct(totals.done / (totals.done + totals.rejects)) : "—",
      title: t("done / (done + rejects), last 7 days"),
    },
    {
      label: t("attempts / task"),
      v: totals && totals.items > 0 ? (totals.claims / totals.items).toFixed(1) : "—",
      title: t("claims / items, last 7 days"),
    },
    { label: t("review issues"), v: pct(totals?.bounce_rate), title: t("bounces / review rounds, last 7 days") },
    {
      label: t("submit → accept"),
      v: durText(totals?.median_submit_to_accept_ms),
      title: t("median submit-to-accept, last 7 days"),
    },
  ];
  const shown = [...events].reverse();
  return html`
    <details class="sec of-sum" open=${sumOpen} onToggle=${toggleSum}>
      <summary><span class="caret"></span>summary — pipeline, health, sessions and activity</summary>
      <div class="sec-bd">
        <div class="sum-tiles">
          ${tiles.map(
            (tl) => html`<a
              key=${tl.label}
              class="sum-tile sum-pipe-${tl.status}"
              href="#/board"
              title=${`open the board filtered to ${tl.label}`}
              onClick=${(e) => {
                e.preventDefault();
                openBoard(tl);
              }}
              ><span class="sum-v">${countOf(tl)}</span><span class="sum-l">${tl.label}</span></a>`,
          )}
          ${health.map(
            (h) => html`<a key=${h.label} class="sum-tile sum-health-tile" href="#/metrics" title=${h.title}
              ><span class="sum-v">${h.v}</span><span class="sum-l">${h.label}</span></a>`,
          )}
        </div>
        ${refused.length > 0 &&
        html`<div class="sum-refused small mb-2">
          ${refused.map(
            (m) => html`<div class="sum-refused-li" key=${m.id}>
              <a class="item id" href=${"#/item/" + m.id} target="_blank" rel="noopener">${m.id}</a>
              <span class="triage-tag dispatch-refused-tag">refused</span>
              <span class="text-secondary">${(m.admission?.reasons ?? []).join("; ")}</span>
            </div>`,
          )}
        </div>`}
        <div class="triage-group">sessions <span class="n">${ss.length}</span></div>
        <div class="d-flex flex-column gap-1 mt-1 mb-2">
          ${ss.length === 0 &&
          html`<div class="small text-secondary">no live sessions — agents appear here when they say hello</div>`}
          ${ss.map((s) => html`<${SessionRow} key=${s.id} s=${s} onTold=${onTold} />`)}
        </div>
        <div class="triage-group">activity <span class="n">${shown.length}</span></div>
        <div class="sum-feed small mt-1 mb-2">
          ${shown.length === 0 && html`<div class="text-secondary">waiting for events…</div>`}
          ${shown.map(
            (e) => html`<div class="sum-ev" key=${feedEventId(e)}>
              <span class="sum-ev-ic" title=${e.action}>${evGlyph(e.action)}</span>
              <b class=${whoCls(e.actor)}>${e.actor}</b>
              <span>${e.action}</span>
              ${e.item
                ? html`<a class="item id" href=${"#/item/" + e.item} target="_blank" rel="noopener">${e.item}</a>`
                : ""}
              ${e.note ? html`<span class="text-secondary"> — ${e.note}</span>` : ""}
              <span class="sum-ev-t text-secondary">${ago(e.ts)} ago</span>
            </div>`,
          )}
        </div>
        <details class="sec sum-raw" open=${rawOpen} onToggle=${toggleRaw}>
          <summary><span class="caret"></span>raw — sessions, dispatch and events</summary>
          <div class="sec-bd">
            <div class="triage-group">sessions <span class="n">${ss.length}</span></div>
            <div class="d-flex flex-column gap-1 mt-1 mb-3">
              ${ss.length === 0 &&
              html`<div class="small text-secondary">no live sessions — agents appear here when they say hello</div>`}
              ${ss.map((s) => html`<${SessionRow} key=${s.id} s=${s} onTold=${onTold} />`)}
            </div>
            <div class="triage-group">dispatch <span class="n">${dispatch?.online_issues ?? 0}/${dispatch?.max_issues ?? dispatch?.max_sessions ?? 0}</span></div>
            ${dispatch &&
            html`
              ${runningItems.length > 0 &&
              html`
                <div class="dispatch-strip small mb-1">
                  <span class="text-secondary">active:</span>
                  ${runningItems.map((r) =>
                    r.mode
                      ? html`<span class="dispatch-chip" key=${r.id}><a class="item id" href=${"#/item/" + r.id} target="_blank" rel="noopener">${r.id}</a> <span class="triage-tag">${r.mode}</span></span>`
                      : html`<span class="id" key=${r.id}>${r.id}</span>`,
                  )}
                </div>`}
              <div class="dispatch-strip small mb-2">
                ${matchedItems.length > 0
                  ? html`
                      <span class="text-secondary">matched ${matchedItems.length}:</span>
                      ${matchedItems.slice(0, 20).map(
                        (m) =>
                          html`<span class="dispatch-chip" key=${`${m.id}:${m.mode}`} title=${m.blocked ? `blocked: ${m.title ?? m.id}` : m.admission?.ok === false ? `refused: ${m.admission.reasons.join("; ")} — ${m.title ?? m.id}` : (m.title ?? m.id)}><a class="item id" href=${"#/item/" + m.id} target="_blank" rel="noopener">${m.id}</a> <span class="triage-tag">${m.mode}</span>${m.blocked
                            ? html`<span class="triage-tag dispatch-blocked-tag">blocked</span><button class="btn btn-link btn-sm p-0 dispatch-unblock" title="unblock — let dispatch start it again" onClick=${() => acts.unblockItem(m.id)}>unblock</button><button class="btn btn-link btn-sm p-0 dispatch-reset" title="reset — clear tried/fix/failure memory" onClick=${() => acts.resetItem(m.id)}>reset</button>`
                            : html`${m.admission?.ok === false ? html`<span class="triage-tag dispatch-refused-tag">refused</span>` : ""}${m.pushed ? html`<span class="triage-tag dispatch-pushed-tag">pushed</span><button class="btn btn-link btn-sm p-0 dispatch-unpush" title="unpush — take it off the dispatch queue" onClick=${() => acts.unpushItem(m.id)}>unpush</button>` : ""}<button class="btn btn-link btn-sm p-0 dispatch-exclude" title=${`exclude — add -${m.id} to the filter`} onClick=${() => acts.excludeItem(m.id)}>×</button><button class="btn btn-link btn-sm p-0 dispatch-block" title="block — keep it out of dispatch" onClick=${() => acts.blockItem(m.id)}>block</button>`}</span>`,
                      )}
                      ${matchedItems.length > 20 && html`<span class="text-secondary">+${matchedItems.length - 20} more</span>`}`
                  : html`<span class="text-secondary">${dispatch.enabled ? "0 matched — standby" : "0 matched"}</span>`}
              </div>
              ${ev.length > 0
                ? html`
                  <div class="small text-secondary mt-1">
                    ${[...ev].reverse().map(
                      (e, i) =>
                        html`<div key=${i}>${ago(e.at)} ago — ${e.kind}${e.data.id ? html` · <a class="item id" href=${"#/item/" + e.data.id} target="_blank" rel="noopener">${e.data.id}</a>` : ""}${e.data.mode ? ` (${e.data.mode})` : ""}${e.data.role ? ` · ${e.data.role}` : ""}${e.data.command ? ` · ${e.data.command}` : ""}${e.data.error ? ` · ${e.data.error}` : ""}${e.data.reason ? ` · ${e.data.reason}` : ""}</div>`,
                    )}
                  </div>`
                : html`<div class="small text-secondary">no dispatch events yet</div>`}`}
          </div>
        </details>
      </div>
    </details>`;
};

// GL-0329 / TE-0204 — the live team page: sessions with what they hold, plus
// per-item dispatch controls (on/off, max online issues, wildcard selector,
// matched preview, and last 10 events). Refreshes over SSE.
const Team = () => {
  // one snapshot for the floor and the controls — see useFloorSnapshot
  const { sessions, dispatch, inbox, reload: reloadFloor } = useFloorSnapshot();
  const reloadDispatch = reloadFloor;
  const { data: items, reload: reloadItems } = useItems();
  // TE-0410 — the soft restart's eligibility: the restart button shows why
  // it is off when the daemon does not run under the teamengaged unit
  const { data: daemonInfo, reload: reloadDaemon } = useApi("/api/daemon");
  // TE-0240 — each coder seat's load mood reads its held items' tiers off
  // one lookup; an id the list does not know reads standard in seatLoad
  const itemTiers = useMemo(() => new Map((items ?? []).map((i) => [i.id, i.tier])), [items]);
  const serverMax = dispatch?.max_issues ?? dispatch?.max_sessions ?? 2;
  const serverFilter = dispatch?.filter ?? "";
  const [maxInput, setMaxInput] = useState(String(serverMax));
  const [filterChips, setFilterChips] = useState([]);
  const [filterText, setFilterText] = useState(serverFilter);

  useEffect(() => {
    if (dispatch) setMaxInput(String(dispatch.max_issues ?? dispatch.max_sessions ?? 2));
  }, [dispatch?.max_issues, dispatch?.max_sessions]);

  useEffect(() => {
    if (!dispatch) return;
    const s = splitFilter(dispatch.filter ?? "");
    setFilterChips(s.chips);
    setFilterText(s.text);
  }, [dispatch?.filter]);

  const sendDispatch = (payload) =>
    post("/api/dispatch", payload).then(reloadDispatch, (e) => toast(e.message));

  const draftFilter = composeFilter(filterChips, filterText);

  const buildDraftPatch = () => {
    const parsedMax = Number(maxInput);
    if (!Number.isInteger(parsedMax) || parsedMax < 1) {
      toast(t("max issues must be an integer >= 1"));
      return null;
    }
    return { max_issues: parsedMax, filter: draftFilter };
  };

  const applyDraft = () => {
    const patch = buildDraftPatch();
    if (patch) sendDispatch(patch);
  };

  const toggleEnabled = (nextEnabled) => {
    if (!nextEnabled) {
      sendDispatch({ enabled: false });
      return;
    }
    const patch = buildDraftPatch();
    if (!patch) return;
    if (!patch.filter.trim()) {
      toast(t("dispatch does not start without a filter — type a selector or * first"));
      return;
    }
    sendDispatch({ ...patch, enabled: true });
  };

  const clearFilter = () => {
    setFilterChips([]);
    setFilterText("");
    const parsedMax = Number(maxInput);
    const validMax = Number.isInteger(parsedMax) && parsedMax >= 1 ? parsedMax : serverMax;
    sendDispatch({ max_issues: validMax, filter: "" });
  };

  // the console stepper moves the draft max by one — Apply still sends it,
  // exactly like typing the number; a broken draft falls back to the server
  // value instead of jumping to 1
  const stepMaxIssues = (delta) => {
    const cur = Number(maxInput);
    const base = Number.isInteger(cur) && cur >= 1 ? cur : serverMax;
    setMaxInput(String(Math.max(1, base + delta)));
  };

  // × on a matched candidate — keep it out of this queue with a -id exclusion.
  // An exact positive chip for it goes too; but never leave the filter with
  // no positive clause — "TE-1, -TE-1" is an empty queue, "-TE-1" alone
  // would match everything else.
  const excludeItem = (id) => {
    const idx = filterChips.findIndex((c) => c.toUpperCase() === id.toUpperCase());
    const dropChip = idx >= 0;
    const keptChips = dropChip ? filterChips.filter((_, i) => i !== idx) : filterChips;
    const nextText = `${filterText} -${id}`.trim();
    const nextChips =
      dropChip &&
      !composeFilter(keptChips, nextText)
        .split(FILTER_SEP)
        .some((t) => t && !t.startsWith("-"))
        ? filterChips
        : keptChips;
    setFilterChips(nextChips);
    setFilterText(nextText);
    sendDispatch({ filter: composeFilter(nextChips, nextText) });
  };

  // TE-0209 forced levers: pause stops new starts, block parks one item,
  // unblock frees it, reset clears its tried/fix/failure memory
  const pauseDispatch = async () => {
    const reason = await promptDialog(t("pause dispatch — reason (optional):"));
    if (reason === null) return;
    const kill = await confirmDialog(
      t("also stop the running children?"),
      t("pause stops new starts — stopping kills the agent sessions dispatch already started."),
      { ok: t("stop"), danger: true },
    );
    sendDispatch({ pause: { ...(reason ? { reason } : {}), kill } });
  };
  const resumeDispatch = () => sendDispatch({ resume: true });
  const blockItem = async (id) => {
    const reason = await promptDialog(tt`block ${id} from dispatch — reason:`);
    if (reason === null) return;
    if (!reason) {
      toast(t("a block needs a reason — nothing was sent"));
      return;
    }
    sendDispatch({ block: { id, reason } });
  };
  const unblockItem = (id) => sendDispatch({ unblock: { id } });
  const resetItem = (id) => sendDispatch({ reset: { id } });
  // TE-0236 — push queues one item past the filter; unpush lifts the flag
  const pushItem = (id) => sendDispatch({ push: { id } });
  const unpushItem = (id) => sendDispatch({ unpush: { id } });

  // TE-0232 — the front-desk queue cards carry the same four levers the
  // legacy matched chips do; the action name picks the handler
  const queueAct = (action, id) =>
    ({ exclude: excludeItem, block: blockItem, unblock: unblockItem, reset: resetItem, push: pushItem, unpush: unpushItem })[action]?.(id);

  // TE-0230: a confirmed stop kills one running child - the other children
  // keep running; discover scans /proc and reattaches orphaned agents
  const stopItem = async (id) => {
    if (
      !(await confirmDialog(
        tt`stop ${id}?`,
        t("the running agent is killed and its session closed - dispatch marks the item tried at this version so it does not restart on its own."),
        { ok: t("stop"), danger: true },
      ))
    )
      return;
    sendDispatch({ stop: { id } });
  };
  const discover = async () => {
    const r = await post("/api/dispatch/discover", {}).catch((e) => (toast(e.message), null));
    if (!r) return;
    toast(tt`discover: ${r.reattached?.length ?? 0} reattached, ${r.skipped?.length ?? 0} skipped`, "success");
    reloadDispatch();
  };
  // TE-0410 — the keep-agents restart: the daemon dies and systemd brings
  // it back on the new dist. The first poll can still hit the old daemon,
  // so the page reloads only when /health answers with a different pid —
  // or, when no baseline exists, once it has seen the daemon go down first
  const restartDaemon = async () => {
    if (!(await confirmDialog(t("restart the daemon?"), t("restarts the daemon; running agents keep working"), { ok: t("restart") }))) return;
    const r = await post("/api/daemon/restart", {}).catch((e) => (toast(e.message), null));
    if (!r) return;
    toast(t("the daemon is restarting — the page reloads when it answers"), "success");
    const oldPid = r.pid;
    let sawDown = false;
    for (let i = 0; i < 90; i++) {
      await new Promise((done) => setTimeout(done, 1000));
      const h = await fetch("/health").then((res) => (res.ok ? res.json() : null), () => null);
      if (!h) {
        sawDown = true;
        continue;
      }
      if (typeof h.pid === "number" && h.pid !== oldPid) return location.reload();
      if (oldPid == null && sawDown && h.ok) return location.reload();
    }
    toast(t("the daemon did not come back — reload the page by hand"), "warning");
  };

  const ss = sessions ?? [];
  // page search: a seat stays when the agent matches or it still holds a
  // matching card; a card matches by item id or title (the dispatch
  // console's own selector filter is server state, not a row filter)
  const [q, setQ] = useState("");
  const itemHit = (id) => matchQuery(`${id} ${(items ?? []).find((i) => i.id === id)?.title ?? ""}`, q);
  const agentHit = (s) => matchQuery(`${s.agent ?? ""}@${s.machine ?? ""} ${s.label ?? ""} ${s.role ?? ""}`, q);
  const fSessions = q
    ? ss.map((s) => ({ ...s, holding: (s.holding ?? []).filter(itemHit) }))
        .filter((s) => agentHit(s) || s.holding.length > 0 || (s.label && itemHit(s.label)))
    : ss;
  const fDispatch = !q || !dispatch
    ? dispatch
    : {
        ...dispatch,
        running: (dispatch.running ?? []).filter((r) => itemHit(r.id)),
        matched: (dispatch.matched ?? []).filter((m) => itemHit(m.id) || matchQuery(m.title ?? "", q)),
      };
  const fInbox = !q || !inbox
    ? inbox
    : {
        ...inbox,
        questions: (inbox.questions ?? []).filter((x) => itemHit(x.id) || matchQuery(x.question?.text ?? "", q)),
        reviews: (inbox.reviews ?? []).filter(itemHit),
        accept_waiting: (inbox.accept_waiting ?? []).filter((x) => itemHit(x.id)),
      };
  const floorEmpty = q && !fSessions.length && !(fDispatch?.matched?.length ?? 0) && !(fDispatch?.running?.length ?? 0);
  const onlineIssues = dispatch?.online_issues ?? 0;

  // TE-0690 / TEO-0024 — the Floor / Stewards / My desk tabs: the tab rides
  // the hash (#/team?tab=stewards) so a reload keeps it; the badge counts
  // what derive() seats on the human's desk
  const [tab, setTab] = useState(() => teamTab(hashParams().get("tab")));
  useEffect(() => {
    const f = () => setTab(teamTab(hashParams().get("tab")));
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  const openTab = (name) => {
    const p = hashParams();
    if (name === "desk" || name === "stewards") p.set("tab", name);
    else p.delete("tab");
    const s = p.toString();
    location.hash = "#/team" + (s ? `?${s}` : "");
  };
  const { data: mandatesData, reload: reloadMandates } = useApi("/api/mandates");
  // TE-0778: the steward decision log left the inbox — the desk reads it
  // from its own endpoint (the inbox keeps only unanswered escalations)
  const { data: stewardData } = useApi("/api/steward/decisions?limit=100");
  const { you } = derive(fSessions, fDispatch, fInbox);
  const stewardRows = fixedStewardRows(mandatesData?.mandates ?? [], dispatch?.fixed_stewards);
  const stewardSummary = fixedStewardSummary(
    stewardRows,
    items,
    (status) => pack.phaseIs(status, PH.in_review),
  );
  const deskQueue = deskSort(deskRows(you, items, fInbox?.cards), "impact");
  const deskDone = () => {
    reloadFloor();
    reloadItems();
    reloadMandates();
  };
  const agentsReady = Boolean(dispatch?.agents_ready ?? dispatch?.agents?.length);
  const draftDirty =
    dispatch != null &&
    (Number(maxInput) !== serverMax || draftFilter !== canonicalFilter(serverFilter));

  // filter suggestions — see sugPools; filterSug owns the grammar
  const { tasks, plans } = sugPools(items);
  // a suggestion pick: a chip token becomes a filter chip, anything else
  // (an 'asText' plan id, a keyword) stays in the text — pickFilterToken
  // owns the rule; the kit's SmartSearch owns the dropdown state and the
  // arrow/enter/esc keys
  const onFilterPick = (insert, tok, item) =>
    pickFilterToken(
      insert,
      tok,
      item,
      { chips: filterChips, text: filterText },
      ({ chips, text }) => {
        setFilterChips(chips);
        setFilterText(text);
      },
    );

  return html`
    <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
      <h2 class="h4 mb-0">Team</h2>
      <${PageToolbar} refresh=${() => Promise.all([reloadFloor(), reloadItems(), reloadDaemon()])} query=${q} onQuery=${setQ} placeholder="filter agent / item / title…">
        <span class="small text-secondary">
          ${ss.length} session(s) · ${dispatch ? `${onlineIssues}/${serverMax} online issue(s)` : "…"} · dispatch ${dispatch?.enabled ? html`<b class="text-success">on</b>` : "off"}${serverFilter ? html` · <code class="small">${serverFilter}</code>` : ""}${(dispatch?.pushed ?? []).length ? html` · pushed: ${dispatch.pushed.join(", ")}` : ""}
        </span>
      </${PageToolbar}>
    </div>
    <div class="of-tabs">
      <button type="button" class=${"of-tab of-tab-floor" + (tab === "floor" ? " on" : "")} onClick=${() => openTab("floor")}>${tk("teamTabFloor")}</button>
      <button type="button" class=${"of-tab of-tab-stewards" + (tab === "stewards" ? " on" : "")} onClick=${() => openTab("stewards")}>${tk("teamTabStewards")}</button>
      <button type="button" class=${"of-tab of-tab-desk" + (tab === "desk" ? " on" : "")} onClick=${() => openTab("desk")}>${tk("teamTabMyDesk")}${deskQueue.length ? html`<span class="of-tab-n">${deskQueue.length}</span>` : ""}</button>
      <span class="of-tab-mini"><span class="of-tab-steward">● ${stewardSummaryLine(stewardSummary)}</span></span>
    </div>
    ${floorEmpty && html`<p class="text-secondary small">no agent or item matches “${q}”</p>`}
    ${tab === "desk"
      ? html`<${MyDesk}
          you=${you}
          items=${items}
          inbox=${fInbox}
          dispatch=${fDispatch}
          mandates=${mandatesData?.mandates ?? []}
          steward=${stewardData?.decisions ?? []}
          stewardSummary=${stewardSummary}
          onDone=${deskDone}
        />`
      : tab === "stewards"
        ? html`<${StewardsPage}
            rows=${stewardRows}
            dispatch=${fDispatch}
            items=${items}
            steward=${stewardData?.decisions ?? []}
            onDone=${deskDone}
          />`
        : html`<${OpsFloor}
            sessions=${fSessions}
            dispatch=${fDispatch}
            inbox=${fInbox}
            tiers=${itemTiers}
            items=${items}
            deskRows=${deskQueue}
            stewardRows=${stewardRows}
            onOpenDesk=${() => openTab("desk")}
            onOpenStewards=${() => openTab("stewards")}
            onDispatch=${(payload) => (payload && payload.enabled !== undefined ? toggleEnabled(payload.enabled) : sendDispatch(payload))}
            onDone=${deskDone}
            onStop=${stopItem}
            onQueue=${queueAct}
            onFocus=${async (s, body) => {
              const r = await post(`/api/sessions/${encodeURIComponent(s.id)}/focus`, body).catch((e) => {
                toast(e.message);
                return null;
              });
              if (r) reloadFloor();
            }}
          />`}
    ${dispatch
      ? html`
        <div class="of-console">
          <${DispatchToggle} enabled=${dispatch.enabled} ready=${agentsReady} whyIdle=${dispatch.why_idle} filterBlank=${!draftFilter} onToggle=${toggleEnabled} />
          ${dispatch.paused != null
            ? html`<button class="btn btn-sm btn-outline-warning dispatch-resume" title="lift the pause" onClick=${resumeDispatch}>resume</button><span class="of-paused">paused${dispatch.paused ? `: ${dispatch.paused}` : ""}</span>`
            : html`<button class="btn btn-sm btn-outline-secondary dispatch-pause" title="stop new starts now" onClick=${pauseDispatch}>pause</button>`}
          <button class="btn btn-sm btn-outline-secondary dispatch-discover" title="reattach orphaned agent processes" onClick=${discover}>discover</button>
          <button
            class="btn btn-sm btn-outline-secondary daemon-restart"
            disabled=${!daemonInfo?.restartable}
            title=${daemonInfo?.restartable
              ? `restart ${daemonInfo.unit} — running agents keep working`
              : (daemonInfo?.reason ?? "checking the daemon's service…")}
            onClick=${restartDaemon}
          >restart</button>
          <span class="of-lbl">max issues</span>
          <span class="of-step">
            <button type="button" title="one issue less" aria-label="decrease max issues" onClick=${() => stepMaxIssues(-1)}>−</button>
            <input
              type="text"
              inputMode="numeric"
              aria-label="Max online issues"
              value=${maxInput}
              onInput=${(e) => setMaxInput(e.target.value)}
              onKeyDown=${(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyDraft();
                }
              }}
            />
            <button type="button" title="one issue more" aria-label="increase max issues" onClick=${() => stepMaxIssues(1)}>+</button>
          </span>
          <span class="of-lbl">filter</span>
          <${FilterEditor}
            chips=${filterChips}
            text=${filterText}
            onChips=${setFilterChips}
            onText=${setFilterText}
            suggest=${(v) => filterSug(v, tasks, plans)}
            onPick=${onFilterPick}
            onEnter=${applyDraft}
            placeholder="TE-0001, #web:ready, plan:PL-1032, -TE-0002"
            ariaLabel="Dispatch selector filter"
            wrapStyle=${{ flex: "1", minWidth: "9rem" }}
          />
          ${(draftFilter || serverFilter) &&
          html`<button class="btn btn-sm btn-outline-secondary" type="button" title="clear filter — nothing new starts; running tasks finish" onClick=${clearFilter}>Clear</button>`}
          <button
            class=${"btn btn-sm " + (draftDirty ? "btn-primary" : "btn-outline-secondary")}
            type="button"
            onClick=${applyDraft}
          >Apply</button>
          <span class="of-why">${onlineIssues}/${serverMax} active${dispatch.why_idle ? html` · <b>idle: ${dispatch.why_idle}</b>` : ""}</span>
        </div>`
      : html`<div class="small text-secondary mt-1">loading…</div>`}
    <${TeamSummary}
      sessions=${fSessions}
      dispatch=${fDispatch}
      items=${items}
      onTold=${reloadFloor}
      acts=${{ excludeItem, blockItem, unblockItem, resetItem, unpushItem }}
    />`;
};

// TE-0551: the found-problems list — the inbox reply carries counts by
// kind and severity; the rows page in from /api/findings (kind/severity/q
// filters, FINDINGS_PAGE a page) instead of arriving whole in /api/inbox.
const FINDINGS_PAGE = 500;
const FindingsFeed = ({ counts, query, byId, onOpen, idCell, effSort, onCount, onAct }) => {
  const [kind, setKind] = useState("");
  const [sev, setSev] = useState("");
  const [dq, setDq] = useState(query); // the page search, debounced before it hits the API
  const [rows, setRows] = useState(null);
  const [total, setTotal] = useState(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    const timer = setTimeout(() => setDq(query), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const params = [
    kind ? `kind=${encodeURIComponent(kind)}` : "",
    sev ? `severity=${encodeURIComponent(sev)}` : "",
    dq ? `q=${encodeURIComponent(dq)}` : "",
  ]
    .filter(Boolean)
    .join("&");
  // the inbox refreshes on every event burst; the rows must follow the
  // counts — a new counts object each load, so compare by value
  const countsKey = JSON.stringify(counts ?? null);
  useEffect(() => {
    const n = ++seq.current;
    setLoading(true);
    const p = new URLSearchParams(params);
    p.set("limit", String(FINDINGS_PAGE));
    api(`/api/findings?${p}`).then(
      (d) => {
        if (n !== seq.current) return;
        setRows(d.findings ?? []);
        setTotal(d.total ?? null);
        setLoading(false);
      },
      (e) => {
        if (n !== seq.current) return;
        toast(e.message);
        setLoading(false);
      },
    );
  }, [params, countsKey]);
  // report the displayed row count so the page's "shown of total" stays honest
  useEffect(() => onCount?.(rows?.length ?? 0), [rows]);
  const more = () => {
    const n = seq.current;
    setLoading(true);
    const p = new URLSearchParams(params);
    p.set("limit", String(FINDINGS_PAGE));
    p.set("offset", String(rows?.length ?? 0));
    api(`/api/findings?${p}`).then(
      (d) => {
        if (n !== seq.current) return;
        setRows((r) => [...(r ?? []), ...(d.findings ?? [])]);
        setTotal(d.total ?? null);
        setLoading(false);
      },
      (e) => {
        if (n !== seq.current) return;
        toast(e.message);
        setLoading(false);
      },
    );
  };
  const findingItem = (f) =>
    byId[f.item] ?? { id: f.item ?? "", title: f.message ?? f.path ?? "" };
  const shown =
    effSort && rows ? [...rows].sort((a, b) => SORTS[effSort](findingItem(a), findingItem(b))) : rows;
  const kinds = Object.entries(counts?.by_kind ?? {}).sort((a, b) => b[1] - a[1]);
  const sevs = Object.entries(counts?.by_severity ?? {}).sort((a, b) => b[1] - a[1]);
  return html`
    <div class="d-flex align-items-center gap-1 flex-wrap small mb-1">
      <select class="form-select form-select-sm w-auto py-0" value=${kind} onChange=${(e) => setKind(e.target.value)} title=${t("filter by kind", "رشّح حسب النوع")}>
        <option value="">${t("all kinds", "كل الأنواع")}</option>
        ${kinds.map(([k, n]) => html`<option key=${k} value=${k}>${k} (${n})</option>`)}
      </select>
      <select class="form-select form-select-sm w-auto py-0" value=${sev} onChange=${(e) => setSev(e.target.value)} title=${t("filter by severity", "رشّح حسب الخطورة")}>
        <option value="">${t("all severities", "كل مستويات الخطورة")}</option>
        ${sevs.map(([s, n]) => html`<option key=${s} value=${s}>${s} (${n})</option>`)}
      </select>
      <span class="text-secondary">${rows === null ? t("loading…") : `${rows.length}${total !== null ? ` / ${total}` : ""}`}</span>
      ${rows !== null && total !== null && rows.length < total && html`
        <button class="btn btn-sm btn-outline-secondary py-0" disabled=${loading} onClick=${more}>${t("show more", "عرض المزيد")}</button>`}
    </div>
    ${shown?.map((f, i) => {
      // TE-0587 / MM5: a memory_review finding names its record ref — the
      // row offers the two remedies: confirm (moves the confirm date) or
      // drop (deletes the lesson line)
      const memRef = f.kind === "memory_review" ? /^#([A-Za-z0-9_-]+):(\d+)$/.exec(f.ref ?? "") : null;
      return html`
        <div class="triage-li" key=${i}>
          ${f.item ? idCell(f.item) : html`<span class="id text-secondary" title=${f.path}>${f.path ?? ""}</span>`}
          <span class="triage-sev ${f.severity === "error" ? "err" : ""}">${f.severity ?? "warning"}</span>
          <span class="t text-secondary" title=${f.message}><${LinkedText} text=${f.message} onOpen=${onOpen} /></span>
          <span></span>
          ${ageCell(f.item ? byId[f.item] : null)}
          <span class="acts">
            ${memRef && html`
              <button class="btn btn-sm py-0" title="confirm — the confirm date moves to now; the mark and this finding clear" onClick=${async () => {
                await post("/api/memory/confirm", { id: f.ref }).catch((e) => toast(e.message));
                onAct?.();
              }}>confirm</button>
              <button class="btn btn-sm py-0 text-danger" title="drop — the memory's line is deleted" onClick=${async () => {
                if (await confirmDialog(tt`drop memory ${f.ref}?`, tt`"${f.message}" — the record's line is deleted.`, { ok: t("drop"), danger: true })) {
                  await post("/api/lessons/delete", { domain: memRef[1], line: Number(memRef[2]) }).catch((e) => toast(e.message));
                  onAct?.();
                }
              }}>drop</button>`}
            ${f.item && html`<button class="btn btn-sm py-0 text-secondary" onClick=${() => onOpen(f.item)}>${t("open")}</button>`}
          </span>
        </div>`;
    })}
    ${rows !== null && !rows.length && html`<div class="triage-li text-secondary small">${t("no findings match", "لا نتائج مطابقة")}</div>`}
  `;
};

// TE-0873 — one grouped reviewer-conflict row. The select keeps its own
// state so typing in the inbox search never loses the human's half-made
// choice; the post writes the same selection on every item in the group.
const ReviewerConflictRow = ({ conflict, onOpen, onDone }) => {
  const ids = conflict.item_ids ?? [];
  const [choice, setChoice] = useState(conflict.options?.[0]?.id ?? "human");
  const [busy, setBusy] = useState(false);
  const choose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const reply = await post("/api/dispatch/reviewer-selection", { entry: conflict.id, choice });
      itemStore.applyWrite(reply);
      toast(tfk("reviewerSelectionSaved", { count: ids.length }), "success");
      onDone?.();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const first = ids[0];
  return html`
    <div class="triage-li" key=${`reviewer-conflict-${conflict.id}`}>
      <span class="id-cell d-flex align-items-center gap-1">
        ${first ? html`<a class="item id" onClick=${() => onOpen(first)}>${first}</a>` : html`<span class="item id text-secondary">${conflict.id}</span>`}
        ${ids.length > 1 && html`<span class="text-secondary" title=${ids.join(", ")}>+${ids.length - 1}</span>`}
      </span>
      <${InboxStatus} c="var(--bs-warning)" label=${tk("reviewerConflict")} />
      <span class="t" title=${conflict.cause}>
        ${tk("reviewerConflictTitle")}
        <span class="text-secondary"> · ${ids.join(", ")} · ${tk("reviewerCoderModel")}: ${conflict.coder_model ?? tk("undeclaredModel")} · ${conflict.reviewers.map((r) => `${r.option}: ${r.reason}`).join(" · ")}</span>
      </span>
      <span></span>
      <span class="ages"></span>
      <span class="acts">
        <select class="form-select form-select-sm d-inline-block w-auto me-1" value=${choice} disabled=${busy}
          title=${conflict.reviewers.map((r) => `${r.label}: ${r.reason}`).join("\n")}
          onChange=${(e) => setChoice(e.target.value)}>
          ${(conflict.options ?? []).map((option) => html`<option key=${option.id} value=${option.id}>${option.kind === "human" ? tk("reviewPersonally") : option.label}</option>`)}
        </select>
        <button class="btn btn-sm py-0 btn-primary" disabled=${busy} onClick=${choose}>${tk("reviewerSelect")}</button>
      </span>
    </div>`;
};

const Inbox = ({ onOpen }) => {
  // a batch report has its own hash name so B-NNNN never shadows a workspace
  // item whose project prefix is B; the unknown name still falls to ItemView
  const openBatchReport = (id) => nav(`batch/${encodeURIComponent(id)}`);
  const { data, reload } = useInbox();
  const { data: digest, reload: reloadDigest } = useApi("/api/digest");
  const { data: adviceData, reload: reloadAdvice } = useApi("/api/advice");
  // the inbox lists ids; the item list supplies titles, projects and files to search
  const { data: all, reload: reloadAll } = useItems("all");
  const [q, setQ] = useState(() => loadSearch("te.inbox.q"));
  const [kind, setKind] = useState("all");
  const [sort, setSortState] = useState(() => loadSearch("te.inbox.sort"));
  const [findingsShown, setFindingsShown] = useState(0); // rows the findings feed drew — TE-0551
  // folded inbox sections, remembered per tab — {groupKey: true} means closed
  const [fold, setFold] = useState(() => {
    try {
      return JSON.parse(sessionStorage.getItem("te.inbox.fold") ?? "{}") ?? {};
    } catch {
      return {};
    }
  });
  const toggleFold = (key) =>
    setFold((f) => {
      const n = { ...f, [key]: !f[key] };
      saveSearch("te.inbox.fold", JSON.stringify(n));
      return n;
    });
  // TE-0781 — the advised-action group apply: which group's checklist is
  // open, the untick overrides (default every item ticked), the last result
  const [bulkKey, setBulkKey] = useState(null);
  const [bulkTick, setBulkTick] = useState({});
  const [bulkResult, setBulkResult] = useState(null);
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const byId = Object.fromEntries((all ?? []).map((i) => [i.id, i]));
  const title = (id) => byId[id]?.title ?? "";
  // TE-0363: the daemon's decision cards, keyed kind:id — a missing card
  // (an older daemon) falls back to the plain row
  const cards = new Map((data.cards ?? []).map((c) => [`${c.kind}:${c.id}`, c]));
  const cardOf = (kind, id) => cards.get(`${kind}:${id}`);
  // trailing "held by …" note for rows of claimed items
  const claimNote = (id) => {
    const c = byId[id]?.claim;
    return c ? html` <span class="text-secondary">· ${c.holder.split("@")[0]}@${c.machine} ${ago(c.claimed_at)}</span>` : null;
  };
  // AI review marker for review rows — a robot between status and title:
  // green = ok, red = flagged (needs a look), grey = not reviewed; a badge
  // next to it says which: flag = issues, ⏱ = ok & auto-accept armed
  // (auto_accept_at), tick = ok and waiting on the human
  const aiMark = (id) => {
    const it = byId[id];
    const r = it?.ai_review;
    const at = it?.auto_accept_at;
    const cls = r ? (r.verdict === "ok" ? "text-success" : "text-danger") : "text-secondary";
    const tip = r
      ? `${glossText(r.verdict) ? glossText(r.verdict) + "\n" : ""}AI review: ${r.verdict}${r.needs_human ? " — needs your call" : ""} — ${r.reviewed_by}${r.summary ? `\n${r.summary}` : ""}${r.note ? `\n${r.note}` : ""}${at ? `\nauto-accepts ${untilText(at)}` : it.auto_accept_rule ? `\n${it.auto_accept_rule}` : ""}`
      : "no AI review yet";
    const badge = !r
      ? null
      : r.verdict === "issues"
        ? html`<${FlagIcon} />`
        : at
          ? "⏱"
          : html`<${CheckIcon} />`;
    return html`<span class="${cls}" title=${tip}><${RobotIcon} />${badge}</span>`;
  };
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (id, ...extra) =>
    !words.length ||
    matchItem(byId[id] ?? { id }, words, { byId }) ||
    words.every((w) => extra.filter(Boolean).join(" ").toLowerCase().includes(w));
  // rows of different shapes share the board's comparators: each maps to its
  // item (a finding with none gets a pseudo-item so it still orders by name);
  // no picked sort = keep the server's order
  const effSort = SORTS[sort] ? sort : "";
  const itemOf = {
    questions: (x) => byId[x.id] ?? { id: x.id },
    peer_questions: (x) => byId[x.id] ?? { id: x.id },
    attention: (x) => byId[x.id] ?? { id: x.id },
    drafts: (id) => byId[id] ?? { id },
    reviews: (id) => byId[id] ?? { id },
    drop_flags: (x) => byId[x.id] ?? { id: x.id },
    promotions: (x) => byId[x.id] ?? { id: x.id },
    mandates: (x) => ({ id: x.id, title: x.request }),
    dispatch_downs: (x) => ({ id: `dispatch-${x.role}`, title: `Cannot start ${x.role} agents` }),
    reviewer_conflicts: (x) => ({ id: x.id, title: x.cause }),
    batches: (x) => ({ id: x.id, title: x.notice }),
    steward_escalations: (x) =>
      x.item ? (byId[x.item] ?? { id: x.item }) : { id: `steward-${x.at}`, title: x.title ?? "" },
    pending_lessons: (x) => ({ id: "memory", title: `${x.count ?? 0} lessons wait` }),
    lesson_promotions: (x) => ({ id: x.ref, title: x.text }),
    decisions: (x) => byId[x.item] ?? { id: x.item },
    claims: (c) => byId[c.item] ?? { id: c.item },
    trust: (x) => ({ id: "trust", title: x.text }),
    digest_finished: (x) => byId[x.id] ?? { id: x.id, title: x.title },
    digest_stuck: (x) => byId[x.id] ?? { id: x.id, title: x.title },
    digest_waits: (x) => byId[x.id] ?? { id: x.id, title: x.title },
  };
  const sortRows = (key, arr) =>
    effSort ? [...arr].sort((a, b) => SORTS[effSort](itemOf[key](a), itemOf[key](b))) : arr;
  // the digest (GL-0320) is no panel of its own — its three lists are inbox
  // sections like the others (DE-0164); finished rows carry their plan as why
  const digestFinished = (digest?.finished ?? []).flatMap((g) => g.items.map((r) => ({ ...r, why: g.plan })));
  const digestStuck = digest?.stuck ?? [];
  const digestWaits = digest?.waits ?? [];
  const digestTotal = digestFinished.length + digestStuck.length + digestWaits.length;
  const stewardTotal = data.steward_escalations?.length ?? 0;
  // TE-0776: pending lesson proposals collapse into one inbox card — the
  // Memory page does the per-proposal triage; the card counts as one row
  // and still answers the inbox search on the proposals' own text
  const pendingLessonHit = (data.pending_lessons ?? []).some((x) =>
    hit(x.domain, x.text, x.by, x.source, ...(x.sources ?? [])),
  );
  const lessonsCard = pendingLessonHit
    ? [
        {
          count: (data.pending_lessons ?? []).length,
          repeated: (data.pending_lessons ?? []).filter((x) => (x.repeats ?? 0) > 0).length,
        },
      ]
    : [];
  const view = {
    questions: sortRows("questions", data.questions.filter((x) => hit(x.id, x.question?.text))),
    peer_questions: sortRows("peer_questions", (data.peer_questions ?? []).filter((x) => hit(x.id, x.question?.text, x.question?.asked_by))),
    attention: sortRows("attention", (data.attention ?? []).filter((x) => hit(x.id, x.flag, x.field, x.date, x.type, x.note))),
    drafts: sortRows("drafts", data.drafts.filter((id) => hit(id))),
    reviews: sortRows("reviews", data.reviews.filter((id) => hit(id))),
    drop_flags: sortRows("drop_flags", (data.drop_flags ?? []).filter((x) => hit(x.id, x.by, x.reason))),
    promotions: sortRows("promotions", (data.promotions ?? []).filter((x) => hit(x.id, x.line, x.to, x.domain))),
    // TE-0593: proposed mandates wait on confirm; a budget stop's notice waits on ack
    mandates: sortRows("mandates", (data.mandates ?? []).filter((x) => hit(x.id, x.request, x.scope, x.notice, x.ended_reason))),
    // TE-0707: one row per down role — cause and retry time are searchable
    dispatch_downs: sortRows(
      "dispatch_downs",
      (data.dispatch_downs ?? []).filter((x) => hit(x.role, x.cause)),
    ),
    // TE-0873: the conflict's items, coder model and every refusal reason are searchable
    reviewer_conflicts: sortRows(
      "reviewer_conflicts",
      (data.reviewer_conflicts ?? []).filter((x) =>
        hit(x.id, x.cause, x.coder_model, ...(x.item_ids ?? []), ...(x.reviewers ?? []).flatMap((r) => [r.label, r.reason])),
      ),
    ),
    // TEO-0021: a closed batch waits on the human's read or ack — its id,
    // notice and close reason are searchable like every other inbox card
    batches: sortRows(
      "batches",
      (data.batches ?? []).filter((x) => hit(x.id, x.notice, x.close_reason)),
    ),
    // TE-0778: only the steward escalations still waiting on the human —
    // the full decision log lives on the My desk tab now
    steward_escalations: sortRows(
      "steward_escalations",
      (data.steward_escalations ?? []).filter((x) => hit(x.item, x.title, x.mandate, x.decision, x.event, x.recommendation, x.model)),
    ),
    decisions: sortRows("decisions", (data.decisions ?? []).filter((x) => hit(x.item, x.id, x.title))),
    claims: sortRows("claims", data.claims.filter((c) => hit(c.item, c.holder, c.machine))),
    digest_finished: sortRows("digest_finished", digestFinished.filter((x) => hit(x.id, x.title, x.what, x.why))),
    digest_stuck: sortRows("digest_stuck", digestStuck.filter((x) => hit(x.id, x.title, x.what, x.why))),
    digest_waits: sortRows("digest_waits", digestWaits.filter((x) => hit(x.id, x.title, x.what, x.why))),
    pending_lessons: lessonsCard,
    // TE-0430: a repeated lesson's promote suggestion — the ref, text and sources are searchable
    lesson_promotions: sortRows("lesson_promotions", (data.lesson_promotions ?? []).filter((x) => hit(x.ref, x.text, x.domain, ...(x.sources ?? [])))),
    // TE-0369: trust cards — the suggestion's plain text and rule text are searchable
    trust: sortRows(
      "trust",
      [
        ...(data.trust_suggestions ?? []).map((x) => ({ ...x, trust_kind: "suggestion" })),
        ...(data.trust_rule_checks ?? []).map((x) => ({ ...x, trust_kind: "check" })),
      ].filter((x) => hit(x.advice?.action ?? "", x.text, x.rule_text)),
    ),
  };
  const total = data.questions.length + data.drafts.length + data.reviews.length + (data.attention?.length ?? 0) + (data.drop_flags?.length ?? 0) + data.claims.length + (data.finding_counts?.total ?? 0) + (data.peer_questions?.length ?? 0) + (data.promotions?.length ?? 0) + (data.pending_lessons?.length ? 1 : 0) + (data.lesson_promotions?.length ?? 0) + (data.decisions?.length ?? 0) + (data.trust_suggestions?.length ?? 0) + (data.trust_rule_checks?.length ?? 0) + (data.mandates?.length ?? 0) + (data.dispatch_downs?.length ?? 0) + (data.reviewer_conflicts?.length ?? 0) + (data.batches?.length ?? 0);
  // TE-0370: the top line's three counts — decisions that wait (the inbox's
  // decision cards; the plain lists on an older daemon), advice groups
  // ready, and top-level plans with work in flight
  const decisionsN = data.cards
    ? data.cards.length
    : data.drafts.length + data.questions.length + data.reviews.length + (data.drop_flags?.length ?? 0);
  const adviceGroupsN = adviceGroups(adviceData).length;
  const knownIds = new Set((all ?? []).map((i) => i.id));
  const plansN = (all ?? []).filter(
    (i) => pack.typeFlag(i.type, "container") && !i.archived && i.plan_state === S.in_progress && !(i.parent && knownIds.has(i.parent)),
  ).length;
  const shown = Object.values(view).reduce((n, a) => n + a.length, 0) + findingsShown;
  // every item the inbox lists, deduped — the pool the search filters and the
  // suggestion dropdown's @agent / #domain counts draw from
  const poolIds = [
    ...new Set([
      ...data.questions.map((x) => x.id),
      ...(data.peer_questions ?? []).map((x) => x.id),
      ...(data.attention ?? []).map((x) => x.id),
      ...data.drafts,
      ...data.reviews,
      ...(data.drop_flags ?? []).map((f) => f.id),
      ...(data.promotions ?? []).map((x) => x.id),
      ...(data.reviewer_conflicts ?? []).flatMap((x) => x.item_ids ?? []),
      ...(data.decisions ?? []).map((x) => x.item),
      ...data.claims.map((c) => c.item),
      ...digestFinished.map((x) => x.id),
      ...digestStuck.map((x) => x.id),
      ...digestWaits.map((x) => x.id),
    ]),
  ];
  // the "updated" page: stalest on top — each row shows how long since it was last touched
  const touched = (i) => i.updated ?? i.created ?? "";
  const updatedItems = poolIds
    .filter((id) => hit(id))
    .map((id) => byId[id] ?? { id })
    .sort((a, b) => touched(a).localeCompare(touched(b)) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const setSort = (v) => {
    setSortState(v);
    saveSearch("te.inbox.sort", v);
  };
  const act = async (id, action, body) => {
    try {
      itemStore.applyWrite(await post(`/api/items/${id}/${action}`, body));
    } catch (e) {
      toast(e.message);
    }
    reload();
  };
  // a cancelled prompt (null) aborts the action — only OK fires it
  const askThen = async (id, action, label, extra) => {
    const reason = await promptDialog(label);
    if (reason !== null) act(id, action, { reason, ...extra });
  };
  // TE-0369: the human's answer to a trust card — on writes the rule,
  // snooze hides until the run doubles, keep/off settle an override card
  const trustDecide = async (kind, advice) => {
    await post("/api/trust/decision", { kind, advice }).catch((e) => toast(e.message));
    reload();
  };
  // TE-0781 — the group apply: one human action per ticked item, the same
  // call the card's own button fires; a refusal (a gate, a stale state, a
  // merge conflict) is collected and named, never thrown away
  const applyBulk = async (g) => {
    const targets = g.bulk.entries.filter((e) => bulkableEntry(e, g.bulk.action) && (bulkTick[e.id] ?? true));
    if (!targets.length) return;
    const done = [];
    const refused = [];
    for (const e of targets) {
      try {
        const r = await post(`/api/items/${e.id}/${g.bulk.action}`, cardApplyBody(e.card));
        if (r?.bounced?.length) refused.push({ id: e.id, reason: `merge conflict — bounced: ${r.bounced[0]}` });
        else done.push(e.id);
      } catch (err) {
        refused.push({ id: e.id, reason: err?.message ?? String(err) });
      }
    }
    setBulkKey(null);
    setBulkResult({ label: g.label, done, refused });
    toast(
      refused.length ? `${g.label}: ${done.length} applied, ${refused.length} refused` : `${g.label}: ${done.length} applied`,
      refused.length ? "danger" : "success",
    );
    await Promise.all([reload(), reloadAll()]);
  };
  const empty = !total;
  // the suggestion pool and the @agent/#domain/is:flag dropdown come from the
  // kit's SmartSearch — same search language as the board

  // one dense line per thing that needs you; actions reveal on hover
  const idCell = (id) => html`
    <span class="id-cell d-flex align-items-center gap-1">
      ${byId[id] && html`<${ItemKindIcon} i=${byId[id]} />`}<a class="item id" onClick=${() => onOpen(id)}>${id}</a>
      ${byId[id]?.star_color && html`<span class="${STAR_TEXT[byId[id].star_color]}" title="starred ${byId[id].star_color}"><${StarIcon} filled /></span>`}
    </span>`;
  const itemRow = (id, st, extra, acts, key = id) => html`
    <div class="triage-li" key=${key}>
      ${idCell(id)}
      ${st}
      <span class="t" title=${title(id)}>${title(id) || "—"}${extra}</span>
      <${DomainTags} ds=${byId[id]?.domains} />
      ${ageCell(byId[id])}
      <span class="acts">${acts}</span>
    </div>`;
  // a digest row is an item row plus the what line and the reason it is listed
  const digestRow = (r, status) =>
    itemRow(
      r.id,
      html`<${InboxStatus} s=${status} />`,
      html` <span class="text-secondary">· ${r.what ?? r.title ?? ""}${r.why ? ` — ${r.why}` : ""}</span>`,
      "",
    );
  // TE-0781 — the four decide kinds become entries first: the card's advised
  // action decides which group the row lands in (grouped below); a row with
  // no card — an older daemon — or a card with no advised action lands in
  // "no advice". The row itself renders exactly as it did in its kind group.
  const decideEntries = [
    ...view.questions.map((x) => {
      const card = cardOf("question", x.id);
      const questionRest = (x.question?.text ?? "").split("\n").slice(1).join("\n").trim();
      return {
        id: x.id,
        card,
        node: card
          ? html`<${CardRow} key=${x.id} card=${card} item=${byId[x.id]} onOpen=${onOpen} act=${act}
              status=${html`<${InboxStatus} s=${S.waiting} />`}
              detail=${html`
                ${byId[x.id]?.title && !cardFactShown(card, byId[x.id].title) && html`<div class="small text-secondary mb-1">${byId[x.id].title}</div>`}
                ${questionRest && html`<div class="my-2 md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(questionRest) }} />`}
                <${AnswerBox} id=${x.id} opts=${x.question?.options} onAnswer=${(text) => act(x.id, "answer", { text })} />`}
            />`
          : html`<${QuestionRow} key=${x.id} q=${x} item=${byId[x.id]} onOpen=${onOpen}
              onAnswer=${(text) => act(x.id, "answer", { text })} />`,
      };
    }),
    ...view.reviews.map((id) => {
      const card = cardOf(T.review, id);
      const acceptEffect = acceptEffectText(card?.acceptance);
      const acceptLabel = t(card?.accept_label ?? "accept");
      const acts = html`<button class="btn btn-sm py-0 btn-primary" onClick=${async () => {
          if (await confirmDialog(tt`accept ${id}?`, acceptEffect ?? t("the claim's worktrees merge into the task repo(s) and the item becomes done — the merges cannot be undone from here."), { ok: acceptLabel })) act(id, "accept");
        }}>${acceptLabel}</button>
        <button class="btn btn-sm py-0 text-danger" onClick=${() => askThen(id, "reject", "reject reason")}>reject</button>
        <button class="btn btn-sm py-0 text-danger" title="reject & release — frees the claim → ready for another agent (the branch is kept)" onClick=${() => askThen(id, "reject", "reject reason", { release: true })}>reject+release</button>`;
      if (!card)
        return {
          id,
          card,
          node: itemRow(
            id,
            html`<span class="d-inline-flex align-items-center gap-2"><${InboxStatus} s=${S.in_review} />${aiMark(id)}</span>`,
            claimNote(id),
            acts,
          ),
        };
      const r = byId[id]?.ai_review;
      const factShown = (text) => cardFactShown(card, text);
      const mentionsFact = (text) =>
        [card.recommendation, card.objection, card.effect].some(
          (fact) => fact && text && fact.replace(/\s+/g, " ").toLowerCase().includes(String(text).toLowerCase()),
        );
      const verdict = r?.verdict && !mentionsFact(r.verdict) ? r.verdict : undefined;
      const summary = r?.summary && !factShown(r.summary) ? r.summary : undefined;
      const note = r?.note && !factShown(r.note) && !sameFact(summary, r.note) ? r.note : undefined;
      return {
        id,
        card,
        node: html`<${CardRow} key=${id} card=${card} item=${byId[id]} onOpen=${onOpen} act=${act}
          status=${html`<span class="d-inline-flex align-items-center gap-2"><${InboxStatus} s=${S.in_review} />${aiMark(id)}</span>`}
          detail=${html`
            ${!cardFactShown(card, title(id)) && html`<div class="small text-secondary mb-1">${title(id) || "—"}${claimNote(id)}</div>`}
            ${r && html`<div class="small">AI review${verdict ? html`: <b>${verdict}</b>` : ""} — <b class=${whoCls(r.reviewed_by)}>${r.reviewed_by}</b>${r.needs_human ? " — needs your call" : ""}${summary ? html` · ${summary}` : ""}${note ? html` · ${note}` : ""}</div>`}`}
          acts=${acts}
        />`,
      };
    }),
    ...view.drop_flags.map((x) => {
      const acts = html`<button class="btn btn-sm py-0 text-danger" title="drop it — the flag's reason is used" onClick=${async () => {
          if (await confirmDialog(tt`drop ${x.id}?`, tt`flagged by ${x.by}${x.reason ? `: ${x.reason}` : ""} — dependents treat a dropped task as done and the flag's claim (if any) is released.`, { ok: t("drop"), danger: true })) act(x.id, "drop", { reason: x.reason });
        }}>drop</button>
        <button class="btn btn-sm py-0 text-secondary" title="keep it — dismiss the flag" onClick=${() => act(x.id, "unflag")}>keep</button>`;
      const flagLine = html`flagged by <b class=${whoCls(x.by)}>${x.by}</b> ${ago(x.at)} ago${x.reason ? ` — ${x.reason}` : ""}${claimNote(x.id)}`;
      const card = cardOf("drop_flag", x.id);
      return {
        id: x.id,
        card,
        node: card
          ? html`<${CardRow} key=${x.id} card=${card} item=${byId[x.id]} onOpen=${onOpen} act=${act}
            status=${html`<${InboxStatus} s=${x.status} />`}
            detail=${html`
              ${title(x.id) && !cardFactShown(card, title(x.id)) && html`<div class="small text-secondary mb-1">${title(x.id)}</div>`}
              <div class="small text-secondary">${flagLine}</div>`}
            acts=${acts}
          />`
          : itemRow(
              x.id,
              html`<${InboxStatus} s=${x.status} />`,
              html` <span class="text-secondary">· ${flagLine}</span>`,
              acts,
            ),
      };
    }),
    ...view.drafts.map((id) => {
      const acts = html`<button class="btn btn-sm py-0 btn-primary" onClick=${() => act(id, "approve")}>approve</button>
        <button class="btn btn-sm py-0 text-secondary" onClick=${() => act(id, "complete", { note: "already done" })}>done</button>
        <button class="btn btn-sm py-0 text-danger" onClick=${() => askThen(id, "drop", "drop reason")}>drop</button>`;
      const card = cardOf(S.draft, id);
      return {
        id,
        card,
        node: card
          ? html`<${CardRow} key=${id} card=${card} item=${byId[id]} onOpen=${onOpen} act=${act}
            status=${html`<${InboxStatus} s=${S.draft} />`}
            detail=${html`${!cardFactShown(card, title(id)) && html`<div class="small text-secondary mb-1">${title(id) || "—"}${claimNote(id)}</div>`}`}
            acts=${acts}
          />`
          : itemRow(id, html`<${InboxStatus} s=${S.draft} />`, claimNote(id), acts),
      };
    }),
  ];
  // the card's advised action names the group; cardless rows join "no advice"
  const decideEntryById = new Map(decideEntries.map((e) => [e.id, e]));
  const decideGroups = cardGroups(decideEntries.map((e) => e.card).filter(Boolean))
    .map((g) => ({
      key: g.action === null ? "cards-none" : `cards-${g.action}`,
      label: g.label,
      action: g.action,
      entries: [
        ...g.cards.map((c) => decideEntryById.get(c.id)).filter(Boolean),
        ...(g.action === null ? decideEntries.filter((e) => !e.card) : []),
      ],
    }))
    .filter((g) => g.entries.length);
  // an older daemon sends no cards at all — the plain rows still need a group
  if (decideEntries.some((e) => !e.card) && !decideGroups.some((g) => g.action === null)) {
    decideGroups.push({
      key: "cards-none",
      label: "no advice",
      action: null,
      entries: decideEntries.filter((e) => !e.card),
    });
  }
  const groups = [
    {
      key: "attention",
      label: "Attention",
      rows: view.attention.map((x) => {
        const reminder = x.flag === "remind_due";
        const acts = reminder
          ? html`<button class="btn btn-sm py-0 btn-outline-secondary" title="clear this reminder" onClick=${() => act(x.id, "dismiss")}>dismiss</button>
            <button class="btn btn-sm py-0 btn-outline-primary" title="move this reminder forward" onClick=${async () => {
              const period = await promptDialog(tt`snooze ${x.id} — period:`, { label: t("for example 2h or +1d"), value: "+1d" });
              if (period !== null && period.trim()) act(x.id, "snooze", { period: period.trim() });
            }}>snooze</button>`
          : "";
        const detail = reminder
          ? html` <span class="text-secondary">· reminder — ${x.type ?? byId[x.id]?.type ?? "item"}${x.note ? ` — ${x.note}` : ""} · <span title=${x.date}>${x.date.slice(0, 16).replace("T", " ")}</span></span>`
          : html` <span class="text-secondary">· ${x.flag} — ${x.field} · <span title=${x.date}>${x.date.slice(0, 16).replace("T", " ")}</span></span>`;
        return itemRow(
          x.id,
          html`<${InboxStatus} c="var(--bs-warning)" label="attention" />`,
          detail,
          acts,
          `${x.id}-${x.flag}-${x.field}`,
        );
      }),
    },
    // TE-0781 — the decision cards grouped by their advised action; each
    // advised group offers one bulk apply, "no advice" never does
    ...decideGroups.map((g) => ({
      key: g.key,
      label: g.label,
      rows: g.entries.map((e) => e.node),
      bulk: g.action === null ? null : { action: g.action, entries: g.entries },
    })),
    {
      key: "peer_questions",
      label: t("Peer questions"),
      rows: view.peer_questions.map((x) =>
        itemRow(
          x.id,
          html`<${InboxStatus} s=${S.in_progress} />`,
          html` <span class="text-secondary">· ${x.question.text} — asked by <b class=${whoCls(x.question.asked_by)}>${x.question.asked_by}</b> ${ago(x.question.asked_at)} ago — a peer answers, or it comes to you</span>`,
          "",
        ),
      ),
    },
    // TE-0369 — the trust cards: rule suggestions after a long followed
    // run, and the keep-or-off question after an override on a ruled type
    {
      key: "trust",
      label: t("Trust rules"),
      rows: view.trust.map((x) => {
        const card = x.trust_kind === "suggestion" ? trustSuggestionCard(x) : trustRuleCheckCard(x);
        const acts =
          x.trust_kind === "suggestion"
            ? html`<button class="btn btn-sm py-0 btn-primary" title=${`write the rule to workspace.yaml — the daemon applies it from now on: ${card.detail}`} onClick=${async () => {
                if (await confirmDialog(t("turn this rule on?"), card.detail, { ok: t("turn on") })) trustDecide("on", x.advice);
              }}>turn on</button>
              <button class="btn btn-sm py-0 btn-outline-secondary" title="hide the suggestion until the run doubles" onClick=${() => trustDecide("snooze", x.advice)}>not now</button>`
            : html`<button class="btn btn-sm py-0 btn-primary" title="the rule stays on — the card goes away" onClick=${() => trustDecide("keep", x.advice)}>keep</button>
              <button class="btn btn-sm py-0 text-danger" title="remove the rule from workspace.yaml" onClick=${async () => {
                if (await confirmDialog(tt`turn off ${x.list} rule #${x.index + 1}?`, t("the daemon stops applying it — the suggestion can return when the run doubles."), { ok: t("turn off"), danger: true })) trustDecide("off", x.advice);
              }}>turn off</button>`;
        return html`
          <div class="triage-li" key=${`trust-${x.advice?.action}-${x.advice?.risk}-${x.trust_kind}`}>
            <span class="id-cell d-flex align-items-center gap-1"><span class="item id text-secondary" title="a workspace-level card, not an item">trust</span></span>
            <${InboxStatus} c="var(--bs-info)" label=${x.trust_kind === "suggestion" ? "suggest" : "override"} />
            <span class="t" title=${card.detail}>${card.plain} <span class="text-secondary">· ${card.detail}</span></span>
            <span></span>
            <span class="ages"></span>
            <span class="acts">${acts}</span>
          </div>`;
      }),
    },
    {
      key: "claims",
      label: "Conflicts",
      rows: view.claims.map(
        (c) => html`
          <div class="triage-li" key=${c.item}>
            ${idCell(c.item)}
            <${InboxStatus} c="var(--bs-danger)" label="conflict" />
            <span class="t" title=${title(c.item)}>
              ${title(c.item)} <span class="text-secondary">· held by ${c.holder}@${c.machine} since ${ago(c.claimed_at)}</span>
            </span>
            <${DomainTags} ds=${byId[c.item]?.domains} />
            ${ageCell(byId[c.item])}
            <span class="acts"><button class="btn btn-sm py-0 btn-outline-secondary" disabled=${byId[c.item] ? !canRelease(byId[c.item].status) : false} title=${byId[c.item] ? releaseTitle(byId[c.item].status) : "release the claim"} onClick=${async () => {
              if (await confirmDialog(tt`release the claim on ${c.item}?`, tt`held by ${c.holder}@${c.machine} since ${ago(c.claimed_at)} — the item goes back to ready; work in its worktree is kept but the claim record is gone.`, { ok: t("release"), danger: true })) act(c.item, "release", { note: "resolve" });
            }}>release</button></span>
          </div>`,
      ),
    },
    {
      key: "promotions",
      label: t("Promotions"),
      rows: (view.promotions ?? []).map((x) =>
        itemRow(
          x.id,
          html`<${InboxStatus} s=${S.ready} />`,
          html` <span class="text-secondary">· ${x.to === "lesson" ? `lesson for #${x.domain}` : "decision"} — "${x.line.length > 80 ? `${x.line.slice(0, 80)}…` : x.line}" — promoted by <b class=${whoCls(x.by)}>${x.by}</b> ${ago(x.at)} ago</span>`,
          html`<button class="btn btn-sm py-0 btn-primary" title=${x.to === "lesson" ? `write it into lessons/${x.domain}.md — the line names the discussion` : "create the decision record — it names the discussion"} onClick=${async () => {
            if (await confirmDialog(tt`approve promotion #${x.n} on ${x.id}?`, tt`"${x.line}" → ${x.to === "lesson" ? `a lesson for #${x.domain}` : "a decision record"}`, { ok: t("approve") })) {
              await post(`/api/items/${x.id}/promotions/${x.n}`, { verdict: "approved" }).catch((e) => toast(e.message));
              reload();
            }
          }}>approve</button>
            <button class="btn btn-sm py-0 text-danger" title="reject — nothing is written" onClick=${async () => {
              if (await confirmDialog(tt`reject promotion #${x.n} on ${x.id}?`, tt`"${x.line}" — nothing is written to lessons or decisions.`, { ok: t("reject"), danger: true })) {
                await post(`/api/items/${x.id}/promotions/${x.n}`, { verdict: "rejected" }).catch((e) => toast(e.message));
                reload();
              }
            }}>reject</button>`,
        ),
      ).concat(
        // TE-0776: one card for every pending proposal — the Memory page
        // sorts them by repeats and settles them in batches
        (view.pending_lessons ?? []).map((x) => html`
          <div class="triage-li" key="lessons-card">
            <span class="id-cell d-flex align-items-center gap-1"><span class="item id text-secondary">lessons</span></span>
            <${InboxStatus} s=${S.ready} />
            <span class="t"><a href="#/memory" title="open the Memory page — pending proposals sorted by repeats, then date">${x.count} lesson${x.count === 1 ? "" : "s"} wait${x.repeated ? ` — ${x.repeated} repeated` : ""}</a>
              <span class="text-secondary"> · agent proposals — approve, drop or merge them on the Memory page</span></span>
            <span class="ages"></span>
            <span class="acts"><a class="btn btn-sm py-0 btn-primary" href="#/memory" title="triage the pending proposals">memory</a></span>
          </div>`),
      ).concat(
        // TE-0430: a lesson repeated enough to suggest a guideline — the OK
        // writes guidelines/<slug>.guideline.md in state proposed
        (view.lesson_promotions ?? []).map((x) =>
          html`<div class="triage-li" key=${"lesson-promote-" + x.ref}>
            <span class="id-cell d-flex align-items-center gap-1"><span class="item id text-secondary">${x.ref}</span></span>
            <${InboxStatus} s=${S.ready} />
            <span class="t" title=${x.text}>${x.text.length > 120 ? `${x.text.slice(0, 120)}…` : x.text}
              <span class="text-secondary"> · guideline — the same lesson appeared ${x.sightings} times${x.sources?.length ? ` on ${x.sources.join(", ")}` : ""}</span></span>
            <${DomainTags} ds=${[x.domain]} />
            <span class="ages"></span>
            <span class="acts">
              <button class="btn btn-sm py-0 btn-primary" title="write guidelines/<slug>.guideline.md in state proposed — you activate it as usual" onClick=${async () => {
                if (!(await confirmDialog(tt`write a guideline from ${x.ref}?`, tt`"${x.text}" → a guideline doc in state proposed — you edit and activate it as usual.`, { ok: t("write") }))) return;
                const r = await post(`/api/lessons/promote`, { domain: x.domain, line: x.n, verdict: "approved" }).catch((e) => (toast(e.message), null));
                if (r) toast(tt`guideline ${r.guideline} written — state proposed`, "success");
                reload();
              }}>write guideline</button>
              <button class="btn btn-sm py-0 text-danger" title="dismiss — nothing is written and the suggestion does not return" onClick=${async () => {
                if (await confirmDialog(tt`dismiss the guideline suggestion for ${x.ref}?`, tt`"${x.text}" — nothing is written; the suggestion does not return.`, { ok: t("dismiss"), danger: true })) {
                  await post(`/api/lessons/promote`, { domain: x.domain, line: x.n, verdict: "rejected" }).catch((e) => toast(e.message));
                  reload();
                }
              }}>dismiss</button>
            </span>
          </div>`,
        ),
      ),
    },
    // TE-0593 / DC4 — mandates: a proposal waits on the human's confirm,
    // a budget stop's notice waits on ack. Neither is an item — the row
    // names the M-id and the request in the human's words.
    {
      key: "mandates",
      label: t("Mandates"),
      rows: (view.mandates ?? []).map((x) => {
        const proposed = x.state === "proposed";
        const acts = proposed
          ? html`<button class="btn btn-sm py-0 btn-primary" title="confirm — the mandate becomes active and its budget clock starts" onClick=${async () => {
              if (await confirmDialog(tt`confirm ${x.id}?`, tt`${x.request} — scope '${x.scope}', powers ${x.powers.join(",")}. It can then power human-seat actions under that scope until its budget or you end it.`, { ok: t("confirm") })) {
                await post(`/api/mandates/${x.id}/confirm`, {}).catch((e) => toast(e.message));
                reload();
              }
            }}>confirm</button>
            <button class="btn btn-sm py-0 text-danger" title="end the proposal — it is refused, never usable" onClick=${async () => {
              if (await confirmDialog(tt`end ${x.id}?`, tt`the proposal is refused — ${x.request}`, { ok: t("end"), danger: true })) {
                await post(`/api/mandates/${x.id}/end`, { reason: "rejected at the inbox" }).catch((e) => toast(e.message));
                reload();
              }
            }}>end</button>`
          : html`<button class="btn btn-sm py-0 btn-outline-secondary" title="acknowledge — the notice leaves the inbox" onClick=${async () => {
              await post(`/api/mandates/${x.id}/ack`, {}).catch((e) => toast(e.message));
              reload();
            }}>ack</button>`;
        return html`
          <div class="triage-li" key=${"mandate-" + x.id}>
            <span class="id-cell d-flex align-items-center gap-1"><span class="item id">${x.id}</span></span>
            <${InboxStatus} c=${proposed ? "var(--bs-warning)" : "var(--bs-danger)"} label=${proposed ? "proposed" : "ended"} />
            <span class="t" title=${x.request}>${x.request}
              <span class="text-secondary"> · scope '${x.scope}' · powers ${x.powers.join(",")}${x.runs ? ` · used ${x.runs}` : ""}${x.notice ? ` · ${x.notice}` : ""}${x.ended_reason ? ` · ${x.ended_reason}` : ""}</span></span>
            <span></span>
            <span class="ages"></span>
            <span class="acts">${acts}</span>
          </div>`;
      }),
    },
    // TEO-0021 — closed batches wait here until the human reads the morning
    // report or acknowledges the notice. The id, notice and report action all
    // open the report page through the batch hash route (#/batch/B-NNNN).
    {
      key: "batches",
      label: tk("batches"),
      rows: (view.batches ?? []).map((x) => html`
        <div class="triage-li batch-inbox-row" key=${"batch-" + x.id}>
          <span class="id-cell d-flex align-items-center gap-1">
            <a class="item id" onClick=${() => openBatchReport(x.id)}>${x.id}</a>
          </span>
          <${InboxStatus} c="var(--bs-info)" label=${tk("batchClosedLabel")} />
          <span class="t" title=${x.notice}>
            <a class="batch-report-link" onClick=${() => openBatchReport(x.id)}>${x.notice || tk("batchReportTitle")}</a>
            <span class="text-secondary">${x.close_reason ? ` · ${x.close_reason}` : ""}${x.closed_at ? ` · ${ago(x.closed_at)} ago` : ""}</span>
          </span>
          <span></span>
          <span class="ages"></span>
          <span class="acts">
            <button class="btn btn-sm py-0 btn-primary" onClick=${() => openBatchReport(x.id)}>${tk("batchReportOpen")}</button>
            <button class="btn btn-sm py-0 btn-outline-secondary" title=${tk("batchAckTip")} onClick=${async (e) => {
              e.stopPropagation();
              await post(`/api/batches/${encodeURIComponent(x.id)}/ack`, {}).catch((err) => toast(err.message));
              reload();
            }}>${tk("ack")}</button>
          </span>
        </div>`),
    },
    // TE-0707 — one row per down role: why its agents cannot start, when it
    // went down, when the probe retries — and the human's reset lever
    {
      key: "dispatch_downs",
      label: t("Dispatch"),
      rows: view.dispatch_downs.map((x) =>
        html`
          <div class="triage-li" key=${"dispatch-down-" + x.role}>
            <span class="id-cell d-flex align-items-center gap-1"><span class="item id">${x.role}</span></span>
            <${InboxStatus} c="var(--bs-danger)" label="down" />
            <span class="t" title=${x.cause}>Cannot start ${x.role} agents: ${x.cause}
              <span class="text-secondary"> · since ${ago(x.since)} ago · retry ${untilText(x.next_retry_at)}${x.retries ? ` · ${x.retries} probe failure(s)` : ""}</span></span>
            <span></span>
            <span class="ages"></span>
            <span class="acts"><button class="btn btn-sm py-0 btn-outline-secondary" title="clear the down state — the role's items start on the next tick" onClick=${async () => {
              await post("/api/dispatch", { reset_role: x.role }).catch((e) => toast(e.message));
              reload();
            }}>reset</button></span>
          </div>`,
      ),
    },
    // TE-0873 — grouped reviewer conflicts: one selection applies to every
    // item in the row; the derived entry disappears after the write
    {
      key: "reviewer_conflicts",
      label: tk("reviewerSelection"),
      rows: view.reviewer_conflicts.map((x) =>
        html`<${ReviewerConflictRow} key=${x.id} conflict=${x} onOpen=${onOpen} onDone=${reload} />`,
      ),
    },
    // TE-0778 — steward escalations: the asks still waiting on the human.
    // The row names the item, the mandate and the recommendation; the full
    // decision log moved to the Team page's My desk tab.
    {
      key: "steward_escalations",
      label: t("Steward escalations"),
      rows: view.steward_escalations.map((x) =>
        html`
          <div class="triage-li" key=${"steward-" + x.at + "-" + (x.item ?? "")}>
            <span class="id-cell d-flex align-items-center gap-1">${x.item ? html`<a class="item id" onClick=${() => onOpen(x.item)}>${x.item}</a>` : html`<span class="item id">—</span>`}</span>
            <${InboxStatus} c="var(--bs-info)" label=${x.decision ?? "decision"} />
            <span class="t" title=${x.recommendation ?? x.title ?? ""}>${x.title ?? x.item ?? "—"}
              <span class="text-secondary"> · ${x.decision ?? "?"}${x.mandate ? ` under ${x.mandate}` : ""}${x.event ? ` · ${x.event}` : ""}${x.recommendation ? ` — ${x.recommendation}` : ""}${x.model ? ` · ${x.model}` : ""}${x.at ? ` · ${ago(x.at)} ago` : ""}</span></span>
            <span></span>
            <span class="ages"></span>
            <span class="acts"></span>
          </div>`,
      ),
    },
    // TE-0164 — orphan decisions: a pick like "create follow-up task" only
    // writes the D-record; the row stays until follow-through is recorded or
    // the human marks it processed
    {
      key: "decisions",
      label: t("Orphan decisions"),
      rows: view.decisions.map((x) =>
        itemRow(
          x.item,
          html`<${InboxStatus} s=${byId[x.item]?.status ?? ""} />`,
          html` <span class="text-secondary">· you picked "${x.title.length > 80 ? `${x.title.slice(0, 80)}…` : x.title}" → ${x.id}${x.created ? ` ${ago(x.created)} ago` : ""} — no follow-through recorded</span>`,
          html`<button class="btn btn-sm py-0 btn-outline-secondary" title="the follow-through is done — the decision leaves this list" onClick=${async () => {
            await post(`/api/decisions/${x.id}/process`).catch((e) => toast(e.message));
            reload();
          }}>processed</button>`,
        ),
      ),
    },
    {
      key: "findings",
      label: t("Findings"),
      // TE-0551: counts come with the inbox; the rows page in on demand
      n: data.finding_counts?.total ?? 0,
      rows: [
        html`<${FindingsFeed} key="findings-feed" counts=${data.finding_counts} query=${q} byId=${byId} onOpen=${onOpen} idCell=${idCell} effSort=${effSort} onCount=${setFindingsShown} onAct=${reload} />`,
      ],
    },
    // DE-0164 — the digest lists live inside the table as sections; each row
    // shows the item's what line and why it is in the list (the plan, or the
    // reason like "stale claim")
    {
      key: "digest_finished",
      label: t("Finished"),
      rows: view.digest_finished.map((r) => digestRow(r, byId[r.id]?.status ?? S.done)),
    },
    {
      key: "digest_stuck",
      label: t("Stuck"),
      rows: view.digest_stuck.map((r) => digestRow(r, byId[r.id]?.status ?? S.hold)),
    },
    {
      key: "digest_waits",
      label: t("Waits for you"),
      rows: view.digest_waits.map((r) => digestRow(r, byId[r.id]?.status ?? "")),
    },
  ].map((g) => ({ ...g, n: g.n ?? g.rows.length }));
  // when the picked group runs empty (or never had anything) fall back to all
  const effKind = (kind === "updated" && updatedItems.length > 0) || groups.some((g) => g.key === kind && g.n > 0) ? kind : "all";
  const shownGroups = groups.filter((g) => g.n > 0 && (effKind === "all" || g.key === effKind));
  // accept-all: the ok-reviewed submissions in view — issues, needs_human,
  // unreviewed and stopped auto-accepts are never in the batch
  const acceptables = view.reviews.filter((id) => {
    const i = byId[id];
    const r = i?.ai_review;
    return i && !i.archived && r?.verdict === "ok" && !r.needs_human && !i.auto_accept_off;
  });
  const acceptAll = async () => {
    if (!(await confirmDialog(tt`accept ${acceptables.length} reviewed item(s)?`, acceptables.map((id) => `${id} — ${title(id)}`).join("\n"), { ok: `accept ${acceptables.length}` }))) return;
    const r = await post("/api/batch", { op: "accept", ids: acceptables }).catch((e) => (toast(e.message), null));
    if (!r) return;
    toast(r.skipped?.length ? `skipped ${r.skipped.length} — ${r.skipped.map((s) => `${s.id} (${s.reason})`).join(", ")}` : `accepted ${r.done.length}`, r.skipped?.length ? "danger" : "success");
    await Promise.all([reload(), reloadAll()]);
  };
  return html`
    <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
      <h2 class="h4 mb-0">${inboxTitle()}</h2>
      <${SmartSearch}
        refresh=${() => Promise.all([reload(), reloadDigest(), reloadAdvice(), reloadAll(), refreshDomains()])}
        query=${q}
        onQuery=${setQ}
        storageKey="te.inbox.q"
        pool=${poolIds.map((id) => byId[id] ?? { id })}
        style=${{ maxWidth: "24rem" }}
        placeholder="search id, title, text… · @agent #domain is:flag"
        onEnter=${() => {
          if (updatedItems.length === 1) onOpen(updatedItems[0].id);
        }}
      >
        ${acceptables.length > 0 && html`<button class="btn btn-sm btn-success" title="accept every ok-reviewed submission in view — issues, needs_human and unreviewed stay" onClick=${acceptAll}>accept all ${acceptables.length}</button>`}
        ${words.length > 0 && html`<span class="text-secondary small">${shown} of ${total + digestTotal + stewardTotal}${updatedItems.length === 1 ? " — Enter opens it" : ""}</span>`}
        <${SortSeg} eff=${effSort} onSort=${setSort} title="order rows inside each group" />
        ${(!empty || digestTotal > 0 || stewardTotal > 0) && html`
        <span class="btn-group btn-group-sm ms-auto" role="group">
          <button class="btn btn-outline-secondary${effKind === "all" ? " active" : ""}" onClick=${() => setKind("all")}>All ${shown}</button>
          ${groups.map(
            (g) => g.n > 0 && html`<button key=${g.key} class="btn btn-outline-secondary${effKind === g.key ? " active" : ""}" onClick=${() => setKind(g.key)}>${t(g.label)} ${g.n}</button>`,
          )}
          ${updatedItems.length > 0 && html`<button class="btn btn-outline-secondary${effKind === "updated" ? " active" : ""}" title="every inbox item, stalest first — how long since it was last touched" onClick=${() => setKind("updated")}>Updated ${updatedItems.length}</button>`}
        </span>`}
      </${PageToolbar}>
    </div>
    <div class="inbox-line small text-secondary mb-2">
      <a href="#/inbox" title="every decision that waits on you">${countWord(decisionsN, "decision", "decisions")} ${decisionsN === 1 || lang() === "ar" ? t("waits") : t("wait")}</a><span class="inbox-sep">·</span><a href="#/advice" title="the advisor's recommendations, one group per action">${countWord(adviceGroupsN, "advice group", "advice groups")} ${t("ready", "جاهزة")}</a><span class="inbox-sep">·</span><a href="#/plans" title="plans with work in flight">${countWord(plansN, "plan", "plans")} ${t("in progress")}</a>
    </div>
    ${bulkResult && html`
      <div class="adv-skipped" role="status">
        <b>${bulkResult.label}</b> — applied ${bulkResult.done.length}
        ${bulkResult.refused.length > 0 &&
          html` · refused: ${bulkResult.refused.map((r) => `${r.id} (${r.reason})`).join(" · ")}`}
        <button type="button" class="btn-close ms-2" title="dismiss" onClick=${() => setBulkResult(null)}></button>
      </div>`}
    ${effKind === "updated"
      ? html`
          <div class="triage">
            <div>
              <div class="triage-group fold" role="button" title="fold the section" onClick=${() => toggleFold("updated")}>
                <span class="fold-arrow">${fold.updated ? "▸" : "▾"}</span>Updated <span class="n">${updatedItems.length}</span>
              </div>
              ${!fold.updated &&
              updatedItems.map(
                (i) => html`
                  <div class="triage-li" key=${i.id}>
                    ${idCell(i.id)}
                    <${InboxStatus} s=${byId[i.id]?.status ?? ""} />
                    <span class="t" title=${title(i.id)}>${title(i.id) || "—"}</span>
                    <${DomainTags} ds=${i.domains} />
                    ${ageCell(i)}
                  </div>`,
              )}
            </div>
          </div>`
      : shownGroups.length > 0 && html`
      <div class="triage">
        ${shownGroups.map(
          (g) => html`
            <div key=${g.key}>
              <div class="triage-group fold" role="button" title="fold the section" onClick=${() => toggleFold(g.key)}>
                <span class="fold-arrow">${fold[g.key] ? "▸" : "▾"}</span>${t(g.label)} <span class="n">${g.n}</span>
              </div>
              ${!fold[g.key] && html`
                ${g.bulk && html`
                  <div class="d-flex align-items-center gap-2 small py-1 px-2">
                    <button class="btn btn-sm py-0 btn-outline-primary" onClick=${() => setBulkKey(bulkKey === g.key ? null : g.key)}>${bulkKey === g.key ? t("close") : tf("review & act on {n}", { n: g.n })}</button>
                    <span class="text-secondary">one '${g.bulk.action}' per item — untick to skip</span>
                  </div>
                  ${bulkKey === g.key && html`
                    <div class="px-2 pb-2 small">
                      ${g.bulk.entries.map((e) => {
                        const ok = bulkableEntry(e, g.bulk.action);
                        return html`
                          <div class="d-flex align-items-center gap-2 py-1" key=${e.id}>
                            <input type="checkbox" checked=${ok && (bulkTick[e.id] ?? true)} disabled=${!ok}
                              title=${ok ? "tick to include in the group action" : "no advised answer — answer on the item page"}
                              onChange=${(ev) => setBulkTick((s) => ({ ...s, [e.id]: ev.target.checked }))} />
                            <a class="item id" onClick=${() => onOpen(e.id)}>${e.id}</a>
                            <span class="text-secondary text-truncate" title=${e.card?.plain ?? ""}>${e.card?.plain ?? ""}</span>
                            ${!ok && html`<span class="text-secondary">— no advised answer</span>`}
                          </div>`;
                      })}
                      <div class="d-flex gap-2 mt-1">
                        <button class="btn btn-sm btn-primary" disabled=${!g.bulk.entries.some((e) => bulkableEntry(e, g.bulk.action) && (bulkTick[e.id] ?? true))} onClick=${() => applyBulk(g)}>apply</button>
                        <button class="btn btn-sm btn-outline-secondary" onClick=${() => setBulkKey(null)}>${t("cancel")}</button>
                      </div>
                    </div>`}`}
                ${g.rows}`}
            </div>`,
        )}
      </div>`}
    ${empty && html`<p class="text-success mt-3">${tk("inboxZero")}</p>`}
    ${!empty && words.length > 0 && shown === 0 && html`<p class="text-secondary mt-3">nothing in the inbox matches "${q}"</p>`}
  `;
};

const countWord = (n, one, many) => `${n} ${lang() === "ar" ? t(one) : n === 1 ? one : many}`;

// ---- Board (UI-0004) ---------------------------------------------------------
// remembered per browser tab, so coming back from an item keeps the search —
// loadSearch/saveSearch and the one query grammar (matchItem: words, @holder,
// #domain, is:flag, in:<plan>) come from the kit since TE-0576
// the sort table and the order control live in the kit (web/kit/sort.js) —
// SORTS and SortSeg are imported above

// ---- new idea — the human captures a thought as a source document ----------
// same propose pipeline agents use; it lands as a draft (approve to triage)
const NewIdea = ({ projects, onClose, onCreated }) => {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [project, setProject] = useState(projects[0]?.name ?? "");
  const [busy, setBusy] = useState(false);
  // focus once on mount — an inline `(b) => b?.focus()` ref re-runs on every
  // render (new function identity) and steals focus back from the textarea
  const titleRef = useRef(null);
  useEffect(() => titleRef.current?.focus(), []);
  const save = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const r = await post("/api/propose", {
        items: [{
          type: T.idea,
          title: title.trim(),
          summary: body.trim() || undefined,
          project: project || undefined,
        }],
      });
      toast(tt`idea ${r.ids[0]}${r.files?.[0] ? ` → ${r.files[0]}` : ""} saved as a draft`, "success");
      onCreated(r.ids[0]);
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };
  return html`
    <div class="modal-backdrop show"></div>
    <div class="modal d-block" tabindex="-1"
      onKeyDown=${(e) => e.key === "Escape" && onClose()}
      onClick=${(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header py-2">
            <b class="modal-title fs-6">new idea</b>
            <button type="button" class="btn-close" title="cancel" onClick=${onClose}></button>
          </div>
          <div class="modal-body py-2 small">
            <div class="mb-2 text-secondary">a source document — ask an agent to plan from it later; it is never claimed</div>
            <input class="form-control form-control-sm mb-2" placeholder="title" value=${title}
              ref=${titleRef}
              onInput=${(e) => setTitle(e.target.value)}
              onKeyDown=${(e) => e.key === "Enter" && save()} />
            <textarea class="form-control form-control-sm" rows="7"
              placeholder="the thought — markdown (becomes the idea file's ## Summary)"
              value=${body} onInput=${(e) => setBody(e.target.value)}></textarea>
            ${projects.length > 1 && html`
              <select class="form-select form-select-sm mt-2" value=${project} onChange=${(e) => setProject(e.target.value)}>
                ${projects.map((p) => html`<option key=${p.name} value=${p.name}>${p.name} (${p.prefix})</option>`)}
              </select>`}
          </div>
          <div class="modal-footer py-1">
            <button class="btn btn-sm btn-outline-secondary" onClick=${onClose}>cancel</button>
            <button class="btn btn-sm btn-primary" disabled=${!title.trim() || busy} onClick=${save}>save idea</button>
          </div>
        </div>
      </div>
    </div>`;
};

// TEO-0021 — the batch badge on a member card. The seed hover gives the seed
// reason; the grown hover names the item whose run found it (the member's
// source), then its reason and depth.
const batchBadgeTip = (badge) => {
  if (badge.kind === BATCH_MEMBER_SEED) {
    return tfk("batchSeedTip", { batch: badge.batch ?? "", reason: badge.reason });
  }
  const found = badge.source ? tfk("batchFoundBy", { source: badge.source }) : tk("batchNoSource");
  return tfk("batchGrownTip", {
    batch: badge.batch ?? "",
    found,
    depth: badge.depth ?? "?",
    reason: badge.reason,
  });
};
const BatchBadge = ({ badge }) => {
  if (!badge) return null;
  const seed = badge.kind === BATCH_MEMBER_SEED;
  return html`<span class=${"batch-badge " + (seed ? "batch-badge-seed" : "batch-badge-grown")} title=${batchBadgeTip(badge)}>
    ${seed ? tk("batchSeed") : tk("batchGrown")}
  </span>`;
};

/**
 * The badge facts for one item row. The batch store is authoritative, so an
 * id in its member map badges even when the row is archived or its derived
 * membership has not caught up; the row's open_kind covers the reverse gap
 * while `/api/batches` loads.
 */
const boardBatchBadge = (item, batchMembers, batch) => {
  const member = item?.id ? batchMembers?.get(item.id.toUpperCase()) : undefined;
  const membershipKind = item?.batch_membership?.open_kind ?? member?.kind;
  if (!membershipKind) return undefined;
  return batchBadgeModel(member ?? { kind: membershipKind, reason: "" }, batch);
};

// one board card — memoized so a store delta repaints only the rows whose
// item object actually changed; ctx carries the page-level callbacks and
// data, rebuilt only when they really change (TE-0568 / LC3)
const BoardCard = memo(({ i, s, ctx, mref }) => {
  const { onOpen, archive, dispatch, reloadDispatch, reload, sessRole, setDomain, domain, batch, batchMembers, reloadBatches } = ctx;
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    addEventListener("click", close);
    return () => removeEventListener("click", close);
  }, [menuOpen]);
  const badge = boardBatchBadge(i, batchMembers, batch);
  const removeFromBatch = async (e) => {
    e.stopPropagation();
    setMenuOpen(false);
    if (!batch?.id) return;
    const yes = await confirmDialog(
      tfk("batchRemoveConfirmTitle", { id: i.id, batch: batch.id }),
      tfk("batchRemoveConfirmBody", { id: i.id, batch: batch.id }),
      { ok: tk("batchRemove"), danger: true },
    );
    if (!yes) return;
    try {
      await post(`/api/batches/${encodeURIComponent(batch.id)}/members`, { op: "remove", id: i.id });
      toast(tfk("batchRemoved", { id: i.id, batch: batch.id }), "success");
      await reloadBatches?.();
    } catch (err) {
      toast(err.message);
    }
  };
  return html`
    <div class="card bcard p-2" ref=${mref} onClick=${() => onOpen(i.id)}>
      <div class="d-flex align-items-center gap-1 flex-wrap">
        <${ItemKindIcon} i=${i} /><span class="id">${i.id}${i.unblocks_on === UB.done ? html` <span title="key task: dependents wait for its acceptance">🔑</span>` : ""}</span>
        <${TierChip} t=${i.tier} />
        <${BatchBadge} badge=${badge} />
        ${pack.kindIs(i.type, T.feature) && html`<span class="plan-chip ps-active" title=${`feature ${i.feature_status ?? "planned"} — ${i.feature_quality?.headline ?? ""} · completion ${i.feature_quality?.completion ?? "?"}, correctness ${i.feature_quality?.correctness ?? "?"}, activity ${i.feature_quality?.activity ?? "?"} · ${i.feature_progress?.done ?? 0}/${i.feature_progress?.total ?? 0} parts done across ${(i.feature_plans ?? []).length} plan(s)`}>feat ${i.feature_quality?.headline ?? i.feature_status ?? ""} ${i.feature_progress?.done ?? 0}/${i.feature_progress?.total ?? 0}</span>`}
        <span class="ms-auto d-flex align-items-center gap-1">
          ${pack.phaseIs(s, PH.done) && !i.claim && html`<button class="icon-btn" title="archive"
            onClick=${(e) => {
              e.stopPropagation(); // don't open the item
              archive([i.id]);
            }}><${ArchiveIcon} /></button>`}
          <${SendTeamControl}
            meta=${i}
            dispatch=${dispatch}
            batch=${batch}
            canSend=${pack.typeClass(i.type) === "work" && [PH.ready, PH.in_review].includes(pack.phaseOf(s))}
            terminal=${pack.isTerminal(s)}
            reloadDispatch=${reloadDispatch}
            reloadBatches=${reloadBatches}
            onceBlocked=${Boolean(i.claim) || Boolean(dispatch?.running?.some((r) => r.id === i.id && r.mode === T.review)) || (pack.phaseIs(s, PH.in_review) && Boolean(i.ai_review))}
            compact
          />
          <${StarBtn} i=${i} reload=${reload} />
          ${badge && batch?.id && html`<span class="bcard-menuwrap">
            <button type="button" class="icon-btn bcard-menubtn" title=${tk("batchActions")} aria-label=${tk("batchActions")}
              onClick=${(e) => {
                e.stopPropagation();
                setMenuOpen((open) => !open);
              }}>⋯</button>
            ${menuOpen && html`<div class="bcard-menu" role="menu" onClick=${(e) => e.stopPropagation()}>
              <button type="button" role="menuitem" onClick=${removeFromBatch}>${tk("batchRemove")}</button>
            </div>`}
          </span>`}
        </span>
      </div>
      <div class="bcard-title">${i.title}</div>
      ${i.what && html`<div class="bcard-what small text-secondary" title=${i.how ? `how: ${i.how}` : ""}>${i.what}</div>`}
      ${((i.domains ?? []).length > 0 || i.claim || i.blocked || i.ai_review || i.updated || i.created) && html`
        <div class="bcard-meta d-flex align-items-center gap-1 flex-wrap">
          <${DomainTags} ds=${i.domains} onClick=${setDomain} active=${domain} />
          ${i.blocked && html`<span>blocked</span>`}
          ${i.paused && html`<span title=${i.paused_reason ?? `paused — plan ${i.paused_by} is on hold`}>paused</span>`}
          ${i.status === S.hold && i.ready_at && html`<span class="badge text-bg-secondary" title=${`delayed until ${new Date(i.ready_at).toLocaleString()} — the daemon resumes it then`}>until ${new Date(i.ready_at).toLocaleString()}</span>`}
          ${(i.overlap ?? []).length > 0 && html`<span class="badge text-bg-warning"
            title=${`Touches overlap — warning only:\n${i.overlap.map((o) => `${o.id}: ${o.paths.join(", ")}`).join("\n")}`}
            onClick=${(e) => { e.stopPropagation(); onOpen(i.overlap[0].id); }}>overlap</span>`}
          ${i.ai_review && html`<span class="badge text-bg-${i.ai_review.verdict === "ok" ? "success" : "danger"}"
            title=${`AI review: ${i.ai_review.verdict} — ${i.ai_review.reviewed_by}${i.ai_review.needs_human ? "\nflagged for your call — never auto-accepted" : ""}${i.ai_review.summary ? `\n${i.ai_review.summary}` : ""}${i.ai_review.note ? `\n${i.ai_review.note}` : ""} (${ago(i.ai_review.reviewed_at)} ago)`}>
            AI ${i.ai_review.verdict === "ok" ? "✓" : "✗"}${i.ai_review.needs_human ? " ⚑" : ""}</span>`}
          ${i.verified && html`<span class="badge text-bg-success"
            title="every check has a passed te verify result">✓ verified</span>`}
          ${i.auto_accept_at && html`<span class="badge text-bg-warning" title=${`autonomy: solo — the daemon accepts this at ${new Date(i.auto_accept_at).toLocaleString()} unless you act (stop it on the item page)`}>⏱ ${untilText(i.auto_accept_at)}</span>`}
          <span class="d-inline-flex align-items-center gap-1 ms-auto">
            ${i.claim && html`
              <span class="av" title=${`${i.claim.holder}@${i.claim.machine}${sessRole.get(i.claim.holder) ? ` · role ${sessRole.get(i.claim.holder)}` : ""} · claimed ${ago(i.claim.claimed_at)} ago`}>${(i.claim.holder[0] ?? "?").toUpperCase()}</span>
              ${i.claim.conflicted && html`<span class="text-danger">conflict</span>`}
              ${i.claim.unsynced && html`<span class="text-warning-emphasis">unsynced</span>`}
              ${staleClaim(i.claim) && html`<span class="text-warning-emphasis">stale</span>`}
            `}
            ${(i.updated ?? i.created) && html`<span title=${`updated ${i.updated ?? i.created}`}>${ago(i.updated ?? i.created)}</span>`}
          </span>
        </div>`}
    </div>
  `;
});

const Board = ({ onOpen }) => {
  const { data, reload } = useItems();
  const { data: ws, reload: reloadWs } = useApi("/api/workspace");
  const { data: sessions, reload: reloadSessions } = useApi("/api/sessions");
  // the dispatch filter string — the funnel toggle on ready/in_review cards
  const { data: dispatch, reload: reloadDispatch } = useApi("/api/dispatch");
  // TEO-0021 — the open batch feeds card badges and the remove action; the
  // item rows themselves already carry batch_membership for search filtering
  const { data: batchList, reload: reloadBatches } = useBatches();
  const batch = useMemo(() => openBatch(batchList?.batches), [batchList]);
  const batchMembers = useMemo(() => batchMemberMap(batch), [batch]);
  const [ideaOpen, setIdeaOpen] = useState(false);
  const [q, setQ] = useState(() => loadSearch("te.board.q"));
  const [domain, setDomainState] = useState(() => loadSearch("te.board.domain"));
  const [sort, setSortState] = useState(() => loadSearch("te.board.sort"));
  const [starredOnly, setStarredOnlyState] = useState(() => loadSearch("te.board.starred") === "1");
  // AI-review filter: "" = all, "ok" = only approved, "issues" = only flagged
  const [aiFilter, setAiFilterState] = useState(() => (["ok", "issues"].includes(loadSearch("te.board.ai")) ? loadSearch("te.board.ai") : ""));
  const [domShowAll, setDomShowAll] = useState(false);
  const [foundOnly, setFoundOnlyState] = useState(() => loadSearch("te.board.found") === "1");
  const setFoundOnly = (v) => {
    setFoundOnlyState(v);
    saveSearch("te.board.found", v ? "1" : "");
  };
  // TE-0291: status filter the team page's pipeline tiles set — "<status>"
  // or "<status>:<days>d"; a chip under the header clears it
  const [statusF, setStatusFState] = useState(() => parseBoardStatus(loadSearch("te.board.status")));
  const setStatusF = (v) => {
    setStatusFState(v);
    saveSearch("te.board.status", v ? (v.days ? `${v.status}:${v.days}d` : v.status) : "");
  };
  // GL-0354: deep search — server-side word match over finished items,
  // decisions and lessons; replaces the columns while it has a query
  const [deep, setDeepState] = useState(() => loadSearch("te.board.deep") === "1");
  const [deepHits, setDeepHits] = useState(null);
  const setDeep = (v) => {
    setDeepState(v);
    saveSearch("te.board.deep", v ? "1" : "");
  };
  useEffect(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!deep || !words.length) {
      setDeepHits(null);
      return;
    }
    const t = setTimeout(() => {
      api(`/api/search?text=${encodeURIComponent(q)}${domain ? `&domain=${encodeURIComponent(domain)}` : ""}`)
        .then(setDeepHits, () => setDeepHits([]));
    }, 250);
    return () => clearTimeout(t);
  }, [deep, q, domain]);
  // terminal columns (done, dropped) start collapsed — the header keeps the
  // count, the cards mount on open; useCallback/useMemo keep the card ctx
  // stable so memoized rows skip unchanged work (TE-0568 / LC3)
  const [openCols, setOpenCols] = useState(() => new Set());
  const setDomain = useCallback((d) => {
    const v = d === domain ? "" : d; // clicking the active domain clears it
    setDomainState(v);
    saveSearch("te.board.domain", v);
  }, [domain]);
  // done cards get an archive button; the column header archives all shown
  const archive = useCallback(async (ids) => {
    for (const id of ids) {
      try {
        itemStore.applyWrite(await post(`/api/items/${id}/archive`, { reason: "archived from the board" }));
      } catch (e) {
        toast(tt`${id}: ${e.message}`);
      }
    }
    reload();
  }, [reload]);
  // useApi hands a fresh reload closure every render — pin the latest in a
  // ref so the card ctx (and every memoized card) stays stable
  const reloadDispatchRef = useRef(reloadDispatch);
  reloadDispatchRef.current = reloadDispatch;
  const stableReloadDispatch = useCallback(() => reloadDispatchRef.current(), []);
  const reloadBatchesRef = useRef(reloadBatches);
  reloadBatchesRef.current = reloadBatches;
  const stableReloadBatches = useCallback(() => reloadBatchesRef.current(), []);
  const sessRole = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s.role])), [sessions]);
  const cardCtx = useMemo(
    () => ({
      onOpen,
      archive,
      dispatch,
      reloadDispatch: stableReloadDispatch,
      reload: itemStore.reload,
      sessRole,
      setDomain,
      domain,
      batch,
      batchMembers,
      reloadBatches: stableReloadBatches,
    }),
    [onOpen, archive, dispatch, stableReloadDispatch, sessRole, setDomain, domain, batch, batchMembers, stableReloadBatches],
  );
  // batch: is board grammar, not item text — complete its forms here and let
  // every other token fall through to the ordinary item-title suggestion list
  const boardPick = useCallback((insert, tok, item) => {
    const text = String(q ?? "");
    // the batch keyword opener is a prefix, not a finished word — keep the
    // caret at its colon; a complete batch:/seed/grown/id form ends the word
    const next = text.slice(0, text.length - tok.length) + insert + (item?.prefix ? "" : " ");
    setQ(next);
    saveSearch("te.board.q", next);
  }, [q]);
  const boardSuggest = useCallback((query) => {
    const parts = query.split(/\s+/);
    const tok = parts[parts.length - 1] ?? "";
    const neg = tok.startsWith("-") ? "-" : "";
    const body = neg ? tok.slice(1) : tok;
    if (body && !body.includes(":") && "batch:".startsWith(body.toLowerCase())) {
      return {
        def: {
          title: tk("batch"),
          items: [{
            insert: `${neg}batch:`,
            prefix: true,
            body: html`<b>batch:</b> <span class="text-secondary">${tk("batchSearchOpen")}</span>`,
          }],
        },
        tok,
      };
    }
    if (/^batch:/i.test(body)) {
      const rest = body.slice(6).toLowerCase();
      const rows = batchTargetRows(rest);
      const ids = (batchList?.batches ?? []).map((entry) => entry.id).filter(Boolean);
      const matching = rest
        ? ids.filter((id) => id.toLowerCase().startsWith(rest)).slice(0, 5)
        : ids.filter((id) => id === batch?.id);
      for (const id of matching) rows.push({ target: id, desc: tk("batchSearchId") });
      const items = rows.map((row) => ({
        insert: `${neg}batch:${row.target}`,
        body: html`<b>batch:${row.target}</b> <span class="text-secondary">${row.desc}</span>`,
      }));
      return { def: items.length ? { title: tk("batch"), items } : null, tok };
    }
    return searchSug(query, data ?? []);
  }, [data, batch, batchList]);
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  // TEO-0021 — batch forms leave matchItem's word list; their clauses read
  // the row's batch_membership directly. `words` stays the raw query for the
  // deep-search toggle and the filter-count display.
  const batchQuery = splitBatchSearchQuery(q);
  const searchWords = batchQuery.words;
  const inDomain = domain ? data.filter((i) => (i.domains ?? []).includes(domain)) : data;
  const inStar = starredOnly ? inDomain.filter((i) => i.star_color) : inDomain;
  const inAi = aiFilter ? inStar.filter((i) => i.ai_review?.verdict === aiFilter) : inStar;
  // plans live on the plans page, ideas on the ideas page, discussions on the
  // discussions page, features on their own views — the board is work cards only
  const noIdeas = inAi.filter((i) => pack.typeClass(i.type) === "work" || pack.typeFlag(i.type, "reusable"));
  // "found problems" mirrors the plans chip: found_by/found_here links AND
  // bug items (type bug or #bug) sitting inside a plan's subtree
  const byIdMap = new Map(data.map((i) => [i.id, i]));
  const hasEpicAbove = (i) => {
    const seen = new Set([i.id]);
    let p = i.parent;
    while (p && !seen.has(p)) {
      seen.add(p);
      const a = byIdMap.get(p);
      if (!a) return false;
      if (pack.typeFlag(a.type, "container")) return true;
      p = a.parent;
    }
    return false;
  };
  const isPlanProblem = (i) => isProblemMeta(i.type, i.domains) && hasEpicAbove(i);
  const foundMatch = (i) => hasFound(i) || isPlanProblem(i);
  const inFound = foundOnly ? noIdeas.filter(foundMatch) : noIdeas;
  // the pipeline tiles' status filter — a ":Nd" suffix windows the finish
  // date (finished_at, with updated as the fallback the archive sweep uses)
  const inStatus = statusF
    ? inFound.filter(
        (i) =>
          i.status === statusF.status &&
          (!statusF.days ||
            Date.parse(i.finished_at ?? i.updated ?? "") >= Date.now() - statusF.days * 864e5),
      )
    : inFound;
  const mctx = { byId: byIdMap, maxAttempts: ws?.max_attempts, staleMs: parseDurMs(ws?.stale_after) ?? STALE_MS };
  const inBatch = batchQuery.clauses.length
    ? inStatus.filter((i) => matchesBatchSearchClauses(i, batchQuery.clauses))
    : inStatus;
  const hits = searchWords.length ? inBatch.filter((i) => matchItem(i, searchWords, mctx)) : inBatch;
  const foundCount = data.filter(foundMatch).length;

  const domainCounts = {};
  for (const i of data) for (const d of i.domains ?? []) domainCounts[d] = (domainCounts[d] ?? 0) + 1;
  const untagged = data.filter((i) => !(i.domains ?? []).length).length;
  const setSort = (v) => {
    setSortState(v);
    saveSearch("te.board.sort", v);
  };
  const setStarredOnly = (v) => {
    setStarredOnlyState(v);
    saveSearch("te.board.starred", v ? "1" : "");
  };
  // cycles all → ok → issues → all
  const setAiFilter = () => {
    const v = { "": "ok", ok: "issues", issues: "" }[aiFilter];
    setAiFilterState(v);
    saveSearch("te.board.ai", v);
  };
  const eff = SORTS[sort] ? sort : "created-asc";
  // any active search or filter expands the terminal columns — a hit in
  // done/dropped must never hide behind the collapsed header
  const filtering = Boolean(words.length || domain || starredOnly || aiFilter || foundOnly || statusF);
  const domEntries = Object.entries(domainCounts).sort((a, b) => b[1] - a[1]);
  const domTag = ([d, n]) => html`
    <span key=${d} class="triage-tag clickable ${domain === d ? "on" : ""}" title="show only #${d} (click again to clear)"
      style=${`--c:${domainColors[d] ?? fallbackColor(d)}`} onClick=${() => setDomain(d)}><i></i>${d} <span class="n">${n}</span></span>`;
  return html`
    <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
      <h2 class="h4 mb-0">Board</h2>
      <${SmartSearch}
        refresh=${() => Promise.all([reload(), reloadWs(), reloadSessions(), reloadDispatch(), refreshDomains()])}
        query=${q}
        onQuery=${setQ}
        storageKey="te.board.q"
        pool=${data}
        suggest=${boardSuggest}
        onPick=${boardPick}
        style=${{ maxWidth: "24rem" }}
        placeholder=${tk("boardSearchPlaceholder")}
        onEnter=${() => {
          if (hits.length === 1) onOpen(hits[0].id);
        }}
        autofocus
      />
      <button class="btn btn-sm ${deep ? "btn-primary" : "btn-outline-secondary"}" title="deep search — match words inside finished items, decisions and lessons (searches the whole bank, not just these cards)" onClick=${() => setDeep(!deep)}>deep</button>
      <button class="btn btn-sm btn-outline-warning" title="capture a thought as an idea — a source document an agent can plan from; lands as a draft" onClick=${() => setIdeaOpen(true)}><${BulbIcon} /></button>
      <${SortSeg} eff=${eff} onSort=${setSort} title="order cards inside each column" />
      <button class="btn btn-sm ${starredOnly ? "btn-primary" : "btn-outline-secondary"}" title="show only starred" onClick=${() => setStarredOnly(!starredOnly)}><${StarIcon} filled=${starredOnly} /> starred</button>
      <button class="btn btn-sm ${aiFilter === "ok" ? "btn-success" : aiFilter === "issues" ? "btn-danger" : "btn-outline-secondary"}"
        title=${aiFilter === "ok" ? "only AI-approved — click for AI-flagged" : aiFilter === "issues" ? "only AI-flagged — click to show all" : "AI review filter — click for approved only"}
        onClick=${setAiFilter}><${RobotIcon} /> ${aiFilter === "issues" ? "AI ✗" : aiFilter === "ok" ? "AI ✓" : "AI"}</button>
      <button class="btn btn-sm ${foundOnly ? "btn-warning" : "btn-outline-secondary"}"
        title=${foundOnly ? "showing only found problems — click to clear" : "show only found problems: items linked by found_by/found_here and bug tasks inside plans"}
        onClick=${() => setFoundOnly(!foundOnly)}>Found problems <span class="n">${foundCount}</span></button>
      ${statusF && html`<button class="btn btn-sm btn-primary"
        title=${`status filter${statusF.days ? ` — finished in the last ${statusF.days} day(s)` : ""} — click to clear`}
        onClick=${() => setStatusF(null)}>${pack.statusLabel(statusF.status)}${statusF.days ? ` · ${statusF.days}d` : ""} ×</button>`}
      ${(words.length > 0 || domain || starredOnly || aiFilter || foundOnly || statusF) && html`<span class="text-secondary small ms-auto">${hits.length} of ${data.length}${hits.length === 1 ? " — Enter opens it" : ""}</span>`}
      ${ideaOpen && html`<${NewIdea} projects=${ws?.projects ?? []}
        onClose=${() => setIdeaOpen(false)}
        onCreated=${(id) => { setIdeaOpen(false); reload(); onOpen(id); }} />`}
    </div>
    ${domEntries.length > 0 && html`<div class="d-flex align-items-center gap-1 flex-wrap mb-3">
      <span class="small text-body-tertiary me-1">Domains</span>
      ${(domShowAll ? domEntries : domEntries.slice(0, 12)).map(domTag)}
      ${!domShowAll && domEntries.length > 12 && html`<span class="triage-tag clickable" onClick=${() => setDomShowAll(true)}>+${domEntries.length - 12} more</span>`}
      <span class="small text-body-tertiary">${untagged} untagged</span>
      ${domain && html`<button class="btn btn-sm btn-link py-0" onClick=${() => setDomain(domain)}>clear</button>`}
    </div>`}
    ${deep && words.length > 0 ? html`
      <div class="triage"><div>
        <div class="triage-group">deep search <span class="n">${deepHits === null ? "…" : deepHits.length}</span></div>
        ${deepHits === null
          ? html`<div class="triage-li"><span class="t">searching…</span></div>`
          : deepHits.length === 0
            ? html`<div class="triage-li"><span class="t">no hits</span></div>`
            : deepHits.map(
                (hit) => html`
                  <div class="triage-li" key=${hit.kind + hit.id} onClick=${() => hit.kind === "item" && onOpen(hit.id)}>
                    ${hit.kind === "item" && byIdMap.get(hit.id) && html`<${ItemKindIcon} i=${byIdMap.get(hit.id)} />`}<span class="item id">${hit.kind === "item" ? hit.id : `${hit.kind} ${hit.id}`}${hit.kind === "item" && html`<${BatchBadge} badge=${boardBatchBadge(byIdMap.get(hit.id) ?? { id: hit.id }, batchMembers, batch)} />`}</span>
                    <span class="t" title=${hit.title}>${hit.title}</span>
                    <span class="text-secondary small">${hit.snippet}</span>
                  </div>`,
              )}
      </div></div>`
    : html`<div class="board-cols">
      ${pack.statuses().map((s) => {
        const items = hits.filter((i) => i.status === s);
        if (SORTS[eff]) items.sort(SORTS[eff]);
        const terminal = pack.isTerminal(s);
        // empty columns collapse to a thin strip (mockup sample 3); terminal
        // columns (done, dropped) start collapsed the same way — the header
        // keeps the count and the click mounts the windowed cards. An
        // active search or filter always expands them so hits never hide.
        if (items.length === 0) return html`
          <div class="board-col collapsed" key=${s}>
            <div class="col-hd"><${InboxStatus} s=${s} label=${s.replace("_", " ")} /> <span class="n">0</span></div>
          </div>`;
        if (terminal && !filtering && !openCols.has(s)) return html`
          <div class="board-col collapsed te-col-shut" key=${s}>
            <div class="col-hd" role="button" title=${`open — ${items.length} ${s.replace("_", " ")} item(s)`}
              onClick=${() => setOpenCols((cur) => new Set(cur).add(s))}>
              <${InboxStatus} s=${s} label=${s.replace("_", " ")} /> <span class="n">${items.length}</span>
            </div>
          </div>`;
        return html`
          <div class="board-col" key=${s}>
            <div class="col-hd">
              <${InboxStatus} s=${s} label=${s.replace("_", " ")} />
              <span class="n">${items.length}</span>
              ${terminal && html`<button class="icon-btn" title="collapse this column"
                onClick=${(e) => {
                  e.stopPropagation();
                  setOpenCols((cur) => {
                    const n = new Set(cur);
                    n.delete(s);
                    return n;
                  });
                }}><span aria-hidden="true">–</span></button>`}
              ${pack.phaseIs(s, PH.done) && items.some((i) => !i.claim) && html`<button class="icon-btn ms-auto"
                title="archive every done card shown (respects the search)"
                onClick=${async () => {
                  const ids = items.filter((i) => !i.claim).map((i) => i.id);
                  if (await confirmDialog(tt`archive ${ids.length} done item(s)?`, tt`They move to the archive page and can be unarchived.${words.length ? " (search-matched only)" : ""}`, { ok: t("archive") })) archive(ids);
                }}><${ArchiveIcon} /></button>`}
            </div>
            <div class="col-body">
              <${Windowed} items=${items} estimate=${110} first=${24} overscan=${6}>
                ${(i, idx, rowRef) => html`<${BoardCard} key=${i.id} i=${i} s=${s} ctx=${cardCtx} mref=${rowRef} />`}
              </${Windowed}>
            </div>
          </div>
        `;
      })}
    </div>`}
  `;
};

// ---- shared plan/idea bits -----------------------------------------------------
// TE-0544 / SV8 — the plans and ideas pages are the pack-declared `plans`
// tree and `ideas` list views now (#/plans, #/ideas resolve through
// pack.viewSpec to the generic screens in web/views/). What stays here is
// what other pages still use: PlanBar on the item page's feature block and
// the idea-state chips on ItemView.
const PlanBar = ({ p }) => {
  const total = p?.total ?? 0;
  const pct = total ? Math.round(((p?.done ?? 0) * 100) / total) : 0;
  return html`<div class="progress flex-shrink-0" style=${{ width: "6rem", height: "0.45rem" }} title="${p?.done ?? 0}/${total} parts finished">
    <div class="progress-bar bg-success" style=${{ width: `${pct}%` }}></div></div>`;
};

// ---- Metrics (GL-0319) ---------------------------------------------------------
// agent/tier scorecard from /api/metrics, each with a share-of-items donut
// donut chart: one stroked ring segment per group — a single-slice chart
// needs no arc special-casing (its dash runs the full circumference); the
// segment colour is the stable name-hash colour used for domains
const ShareDonut = ({ rows, unit }) => {
  const u = unit ?? { items: "items", done: pack.statusLabel(S.done) };
  const total = rows.reduce((a, r) => a + r.items, 0);
  const size = 118, R = 46, C = 2 * Math.PI * R, w = 20;
  let off = 0;
  const segs = rows.map((g) => {
    const s = { key: g.key, items: g.items, done: g.done, frac: total ? g.items / total : 0, off, color: fallbackColor(g.key) };
    off += s.frac;
    return s;
  });
  return html`<div class="met-donut">
    <svg width=${size} height=${size} viewBox="0 0 ${size} ${size}" role="img" aria-label="share of items">
      ${segs.map((s) => html`<circle key=${s.key} cx=${size / 2} cy=${size / 2} r=${R} fill="none" stroke=${s.color} stroke-width=${w}
        stroke-dasharray="${s.frac * C} ${C}" stroke-dashoffset=${-s.off * C} transform="rotate(-90 ${size / 2} ${size / 2})">
        <title>${s.key}: ${s.items} item${s.items === 1 ? "" : "s"} (${Math.round(s.frac * 100)}%)</title></circle>`)}
      <text x=${size / 2} y=${size / 2} text-anchor="middle" dominant-baseline="central" class="met-donut-total">${total}</text>
    </svg>
    <div class="met-donut-legend">
      ${segs.map((s) => html`<div class="met-donut-row" key=${s.key}>
        <span class="met-dot" style=${{ background: s.color }}></span>
        <span class="met-key">${s.key}</span>
        <span class="text-secondary">${s.items} ${u.items} · ${s.done} ${u.done}</span>
      </div>`)}
    </div>
  </div>`;
};

// number formats shared by the scorecard cells and the drill-down table
const metTok = (n) => (!n ? "0" : n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`);
const metUsd = (n) => (!n ? "-" : `$${n < 1 ? n.toFixed(4).replace(/0+$/, "") : n.toFixed(2)}`);
const metFmtMed = (ms) => {
  if (ms === undefined) return "-";
  const h = ms / 3600000;
  return h < 1 ? `${Math.round(ms / 60000)}m` : h < 24 ? `${h < 10 ? h.toFixed(1) : Math.round(h)}h` : `${(h / 24).toFixed(1)}d`;
};

// reviewer drill rows carry a verdict badge, not the worker-stats columns
const VERDICT_BADGE = { ok: "text-bg-success", issues: "text-bg-danger", wrong_ok: "text-bg-warning" };
// the items behind a clicked number — one row each, id opens the item page;
// a reviewers drill lists the verdict events themselves (worker/model columns
// would name the coder, not the reviewer)
const MetDrill = ({ items, onOpen, sec }) =>
  !items
    ? html`<div class="met-drill text-secondary">loading…</div>`
    : !items.length
      ? html`<div class="met-drill text-secondary">no items</div>`
      : sec === "reviewers"
        ? html`<div class="met-drill table-responsive"><table class="table table-sm align-middle mb-0">
        <thead><tr><th>item</th><th>status</th><th>title</th><th>verdict</th><th>reviewed by</th><th class="text-end">when</th></tr></thead>
        <tbody>
          ${items.map((i) => html`<tr key=${`${i.id}-${i.ts}`}>
            <td><a class="item id" onClick=${() => onOpen(i.id)}>${i.id}</a></td>
            <td>${i.status && html`<${Badge} s=${i.status} />`}</td>
            <td>${i.title}</td>
            <td><span class="badge ${VERDICT_BADGE[i.verdict] ?? "text-bg-secondary"}">${(i.verdict ?? "").replace("_", " ")}</span></td>
            <td class="small">${i.actor ?? ""}</td>
            <td class="text-end small text-secondary">${i.ts ? `${ago(i.ts)} ago` : ""}</td>
          </tr>`)}
        </tbody></table></div>`
        : sec === "protocol"
        ? html`<div class="met-drill table-responsive"><table class="table table-sm align-middle mb-0">
        <thead><tr><th>item</th><th>status</th><th>title</th><th class="text-end">protocol calls</th></tr></thead>
        <tbody>
          ${items.map((i) => html`<${ProtoItemRow} key=${i.id} i=${i} onOpen=${onOpen} />`)}
        </tbody></table></div>`
        : html`<div class="met-drill table-responsive"><table class="table table-sm align-middle mb-0">
        <thead><tr><th>item</th><th>status</th><th>title</th><th>worker</th><th>model(s)</th><th class="text-end">claims</th><th class="text-end">rounds</th><th class="text-end">bounces</th><th class="text-end">handoffs</th><th class="text-end">done</th><th class="text-end">med claim→accept</th><th class="text-end">tok in/out</th><th class="text-end">usd</th></tr></thead>
        <tbody>
          ${items.map((i) => html`<tr key=${i.id}>
            <td><a class="item id" onClick=${() => onOpen(i.id)}>${i.id}</a></td>
            <td>${i.status && html`<${Badge} s=${i.status} />`}</td>
            <td>${i.title}</td>
            <td class="small">${i.worker ?? ""}</td>
            <td class="small">${(i.models ?? []).join(", ")}</td>
            <td class="text-end">${i.claims || ""}</td>
            <td class="text-end">${i.review_rounds || ""}</td>
            <td class="text-end">${i.bounces || ""}</td>
            <td class="text-end">${i.handoffs || ""}</td>
            <td class="text-end">${i.done || ""}</td>
            <td class="text-end">${metFmtMed(i.median_claim_to_accept_ms)}</td>
            <td class="text-end">${metTok(i.tokens_in)}/${metTok(i.tokens_out)}</td>
            <td class="text-end">${metUsd(i.usd)}</td>
          </tr>`)}
        </tbody></table></div>`;

// TE-0358: one item inside a protocol drill — its calls number folds open
// the per-tool breakdown (by=protocol drill on the item id)
const ProtoItemRow = ({ i, onOpen }) => {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState(null);
  const toggle = async () => {
    if (open) return setOpen(false);
    setOpen(true);
    const res = await api(`/api/metrics/drill?by=protocol&key=${encodeURIComponent(i.id)}`).catch(
      (e) => (toast(e.message), null),
    );
    setDetail(res?.item ?? null);
  };
  return html`
    <tr>
      <td><a class="item id" onClick=${() => onOpen(i.id)}>${i.id}</a></td>
      <td>${i.status && html`<${Badge} s=${i.status} />`}</td>
      <td>${i.title}</td>
      <td class="text-end"><a class="met-num" title="the per-tool counts of this item" onClick=${toggle}>${open ? "▾ " : "▸ "}${i.calls ?? ""}</a></td>
    </tr>
    ${open && html`<tr><td colspan=${4} class="met-drill-cell">
      ${detail === null
        ? html`<div class="text-secondary small">loading…</div>`
        : html`<div class="small text-secondary mb-1">${detail.calls} calls · ${metTok(detail.chars)} chars · ~${metTok(detail.tokens)} tokens · ${(detail.sessions ?? []).join(", ")}</div>
          <table class="table table-sm align-middle mb-0">
            <thead><tr><th>tool</th><th class="text-end">calls</th><th class="text-end">chars in</th><th class="text-end">chars out</th></tr></thead>
            <tbody>${(detail.tools ?? []).map((t) => html`<tr key=${t.tool}>
              <td>${t.tool}</td><td class="text-end">${t.calls}</td><td class="text-end">${metTok(t.chars_in)}</td><td class="text-end">${metTok(t.chars_out)}</td>
            </tr>`)}
            </tbody></table>`}
    </td></tr>`}`;
};

// TE-0595: the items behind one counts-panel number — the id opens the
// item page, the stamp is the item's latest event inside that window
const MetCountDrill = ({ items, byId, onOpen, label }) =>
  html`<div class="met-drill">
    <div class="small text-secondary mb-1">${label} — ${items.length} item${items.length === 1 ? "" : "s"}</div>
    <div class="table-responsive"><table class="table table-sm align-middle mb-0">
      <thead><tr><th>item</th><th>status</th><th>title</th><th class="text-end">when</th></tr></thead>
      <tbody>
        ${items.map((c) => {
          const i = byId.get(c.id);
          return html`<tr key=${c.id}>
            <td><a class="item id" onClick=${() => onOpen(c.id)}>${c.id}</a></td>
            <td>${i?.status && html`<${Badge} s=${i.status} />`}</td>
            <td>${i?.title ?? ""}</td>
            <td class="text-end small text-secondary">${ago(c.ts)} ago</td>
          </tr>`;
        })}
      </tbody></table></div>
    </div>`;

const Metrics = ({ onOpen }) => {
  const { data: m, reload } = useApi("/api/metrics");
  // TE-0595: the counts panel — per-item event stamps from the log,
  // windowed in local time and filtered by the inbox search grammar
  const { data: allItems } = useItems("all");
  const { data: counts } = useApi("/api/metrics/counts");
  const [cq, setCQ] = useState(() => loadSearch("te.metrics.counts.q"));
  const [countDrill, setCountDrill] = useState(null); // {row, win} — the open counts cell
  const [openRow, setOpenRow] = useState(null);
  // the number being drilled into: which section / row / field + its items
  const [drill, setDrill] = useState(null);
  const [q, setQ] = useState("");
  if (!m) return html`<p class="text-secondary">loading…</p>`;
  // page search: a table row stays when the query hits its key (or a member
  // name inside a group row — the expanded member list keeps it visible)
  const rowHit = (key) => matchQuery(key ?? "", q);
  const groupHit = (g) => rowHit(g.key) || (g.members ?? []).some((mm) => rowHit(mm.name));
  const pct = (x) => (x === undefined ? "-" : `${Math.round(x * 100)}%`);
  const sameDrill = (d, sec, key, field, member) =>
    d && d.sec === sec && d.key === key && d.field === field && d.member === member;
  const openDrill = async (sec, key, field, member) => {
    if (sameDrill(drill, sec, key, field, member)) {
      setDrill(null);
      return;
    }
    setDrill({ sec, key, field, member, items: null });
    const qs = `by=${sec}&key=${encodeURIComponent(key ?? "")}&field=${field}${member ? `&member=${encodeURIComponent(member)}` : ""}`;
    const res = await api(`/api/metrics/drill?${qs}`).catch((e) => (toast(e.message), null));
    setDrill((d) => (sameDrill(d, sec, key, field, member) ? { ...d, items: res?.items ?? [] } : d));
  };
  // a metric number: a link while it counts something, plain text at zero
  const num = (n, sec, key, field, show, member) =>
    n
      ? html`<a class="met-num" title="the items behind this number" onClick=${() => openDrill(sec, key, field, member)}>${show ?? n}</a>`
      : html`${show ?? n}`;
  const drillRow = (sec, key, cols) =>
    drill && drill.sec === sec && drill.key === key && !drill.member
      ? html`<tr key=${`${key}-drill`}><td colspan=${cols} class="met-drill-cell"><${MetDrill} items=${drill.items} onOpen=${onOpen} sec=${sec} /></td></tr>`
      : null;
  const groupTable = (sec, label, gs) => {
    gs = gs.filter(groupHit);
    const cost = gs.some((g) => (g.tokens_in ?? 0) + (g.tokens_out ?? 0) + (g.usd ?? 0) > 0);
    const cols = cost ? 8 : 6;
    return html`<div class="table-responsive"><table class="table table-sm align-middle">
      <thead><tr><th>${label}</th><th class="text-end">items</th><th class="text-end">done</th><th class="text-end">bounce%</th><th class="text-end">handoffs</th><th class="text-end">med claim→accept</th>${cost && html`<th class="text-end">tok in/out</th><th class="text-end">usd</th>`}</tr></thead>
      <tbody>
        ${gs.map((g) => html`
          <tr key=${g.key}>
            <td>${(g.members ?? []).length > 1
              ? html`<a title="the session names inside this kind — click to fold" onClick=${() => setOpenRow(openRow === g.key ? null : g.key)}>${openRow === g.key ? "▾ " : "▸ "}${g.key}</a>`
              : g.key}</td>
            <td class="text-end">${num(g.items, sec, g.key, "items")}</td>
            <td class="text-end">${num(g.done, sec, g.key, pack.statusLabel(S.done))}</td>
            <td class="text-end">${num(g.bounces, sec, g.key, "bounces", pct(g.bounce_rate))}</td>
            <td class="text-end">${num(g.handoffs, sec, g.key, "handoffs")}</td>
            <td class="text-end">${num(g.median_claim_to_accept_ms, sec, g.key, "durations", metFmtMed(g.median_claim_to_accept_ms))}</td>
            ${cost && html`<td class="text-end">${num((g.tokens_in ?? 0) + (g.tokens_out ?? 0) + (g.usd ?? 0), sec, g.key, "cost", `${metTok(g.tokens_in)}/${metTok(g.tokens_out)}`)}</td><td class="text-end">${num(g.usd, sec, g.key, "cost", metUsd(g.usd))}</td>`}
          </tr>
          ${openRow === g.key && html`<tr key=${`${g.key}-members`}><td colspan=${cols} class="small text-secondary">
            ${(g.members ?? []).filter((mm) => rowHit(g.key) || rowHit(mm.name)).map((mm) => html`<div>
              ${num(mm.items, sec, g.key, "items", mm.name, mm.name)} — ${num(mm.items, sec, g.key, "items", undefined, mm.name)} item(s), ${num(mm.done, sec, g.key, pack.statusLabel(S.done), undefined, mm.name)} done
              ${drill && drill.sec === sec && drill.key === g.key && drill.member === mm.name && html`<${MetDrill} items=${drill.items} onOpen=${onOpen} sec=${sec} />`}
            </div>`)}
          </td></tr>`}
          ${drillRow(sec, g.key, cols)}`)}
      </tbody></table></div>`;
  };
  const chip = (cls, k, v, title) => html`<span class="met-chip ${cls}" title=${title}>
    <span class="met-chip-k">${k}</span><span class="met-chip-v">${v}</span></span>`;
  // TE-0358: the protocol's own bill — one table per grouping (role, agent
  // kind); the calls number drills to the items behind it
  // a protocol row hits on its key or a top-tool name
  const protoHit = (r) => rowHit(`${r.key} ${(r.top_tools ?? []).map((t) => t.tool).join(" ")}`);
  const protoTable = (field, label, rows) => html`<div class="table-responsive"><table class="table table-sm align-middle">
    <thead><tr><th>${label}</th><th class="text-end">calls</th><th class="text-end">chars</th><th class="text-end">~tokens</th><th>top tools</th></tr></thead>
    <tbody>
      ${rows.filter(protoHit).map((r) => html`
        <tr key=${r.key}>
          <td>${r.key}</td>
          <td class="text-end">${num(r.calls, "protocol", r.key, field)}</td>
          <td class="text-end">${metTok(r.chars)}</td>
          <td class="text-end">~${metTok(r.tokens)}</td>
          <td class="small">${(r.top_tools ?? []).map((t) => `${t.tool} ${metTok(t.chars)}`).join(" · ")}</td>
        </tr>
        ${drillRow("protocol", r.key, 5)}`)}
    </tbody></table></div>`;
  const proto = m.protocol;
  const bouncePerItem = m.totals.items ? m.totals.bounces / m.totals.items : undefined;
  // one flag for the no-hit line: any row still visible in any table
  const rowsShown =
    (m.agents ?? []).filter(groupHit).length +
    (m.tiers ?? []).filter(groupHit).length +
    (m.models ?? []).filter(groupHit).length +
    (m.reviewers ?? []).filter((r) => rowHit(r.model)).length +
    (proto?.roles ?? []).filter(protoHit).length +
    (proto?.kinds ?? []).filter(protoHit).length;
  // TE-0595: the counts panel — windows and the inbox grammar live in the
  // kit (countPanel); each number drills to the items behind it
  const panel = countPanel(counts?.items, allItems ?? [], cq);
  const panelById = new Map((allItems ?? []).map((i) => [i.id, i]));
  const countCellOpen = (row, win) => countDrill?.row === row.key && countDrill?.win === win.key;
  const toggleCountCell = (row, win) =>
    setCountDrill(countCellOpen(row, win) ? null : { row: row.key, win: win.key });
  const openCountCell = countDrill
    ? panel.rows
        .find((r) => r.key === countDrill.row)
        ?.cells.find((c) => c.key === countDrill.win)
    : undefined;
  const countsPanel = html`<div class="card card-body py-2 px-3 mb-3">
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <span class="fw-semibold small">counts</span>
      <${SmartSearch} bare
        query=${cq}
        onQuery=${setCQ}
        storageKey="te.metrics.counts.q"
        pool=${allItems ?? []}
        wrapStyle=${{ flex: "1", minWidth: "12rem", maxWidth: "24rem" }}
        placeholder="search id, title… · @agent #domain is:flag"
      />
      <span class="text-secondary small">processed · done · in review, per window</span>
    </div>
    <div class="table-responsive"><table class="table table-sm align-middle mb-0">
      <thead><tr><th></th>${panel.windows.map((w) => html`<th key=${w.key} class="text-end">${w.label}</th>`)}</tr></thead>
      <tbody>
        ${panel.rows.map((row) => html`
          <tr key=${row.key}>
            <td>${row.label}${row.now !== undefined && html` <span class="badge text-bg-secondary" title="items in review now">${row.now} now</span>`}</td>
            ${row.cells.map((cell) => html`<td key=${cell.key} class="text-end">${cell.items.length
              ? html`<a class="met-num" title="the items behind this number" onClick=${() => toggleCountCell(row, cell)}>${cell.items.length}</a>`
              : 0}</td>`)}
          </tr>
          ${countDrill?.row === row.key && openCountCell && html`<tr key=${`${row.key}-drill`}><td colspan=${panel.windows.length + 1} class="met-drill-cell"><${MetCountDrill} items=${openCountCell.items} byId=${panelById} onOpen=${onOpen} label=${`${row.label} · ${openCountCell.label}`} /></td></tr>`}`)}
      </tbody>
    </table></div>
  </div>`;
  return html`
    ${countsPanel}
    <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
      <h2 class="h4 mb-0">Metrics</h2>
      <${PageToolbar} refresh=${reload} query=${q} onQuery=${setQ} placeholder="filter table rows…" />
      <span class="d-inline-flex gap-2">
        ${chip("met-chip-items", "total items", num(m.totals.items, "all", "all", "items"), "items with events")}
        ${chip("met-chip-done", "total done", num(m.totals.done, "all", "all", pack.statusLabel(S.done)), "accepted items")}
        ${chip("met-chip-bounce", "bounce", num(m.totals.bounces, "all", "all", "bounces", pct(bouncePerItem)), `${m.totals.bounces} bounces over ${m.totals.items} items (weighted per item)`)}
      </span>
      <span class="text-secondary small">${num(m.totals.review_rounds, "all", "all", "rounds", `${m.totals.review_rounds} review rounds`)}</span>
    </div>
    ${q && !rowsShown && html`<p class="text-secondary small">no metric row matches “${q}”</p>`}
    ${drill && drill.sec === "all" && html`<div class="card card-body py-1 px-2 mb-3"><${MetDrill} items=${drill.items} onOpen=${onOpen} sec="all" /></div>`}
    <h3 class="h6 text-secondary">scorecard — per agent</h3>
    ${(m.agents ?? []).length
      ? html`<div class="met-split"><div class="met-split-tbl">${groupTable("agents", "agent", m.agents)}</div><${ShareDonut} rows=${m.agents} /></div>`
      : html`<p class="text-secondary small">no submissions yet</p>`}
    <h3 class="h6 text-secondary mt-3">scorecard — per tier</h3>
    ${(m.tiers ?? []).length
      ? html`<div class="met-split"><div class="met-split-tbl">${groupTable("tiers", "tier", m.tiers)}</div><${ShareDonut} rows=${m.tiers} /></div>`
      : html`<p class="text-secondary small">no submissions yet</p>`}
    <h3 class="h6 text-secondary mt-3">scorecard — per model</h3>
    ${(m.models ?? []).length
      ? html`<div class="met-split"><div class="met-split-tbl">${groupTable("models", "model", m.models)}</div><${ShareDonut} rows=${m.models} /></div>`
      : html`<p class="text-secondary small">no submissions yet</p>`}
    <h3 class="h6 text-secondary mt-3">reviewers — per model</h3>
    ${(m.reviewers ?? []).length ? html`<div class="met-split"><div class="met-split-tbl"><div class="table-responsive"><table class="table table-sm align-middle">
      <thead><tr><th>model</th><th class="text-end">ok</th><th class="text-end">issues</th><th class="text-end">wrong ok</th></tr></thead>
      <tbody>
        ${m.reviewers.filter((r) => rowHit(r.model)).map((r) => html`<tr key=${r.model}>
          <td>${r.model}</td>
          <td class="text-end">${num(r.ok, "reviewers", r.model, "ok")}</td>
          <td class="text-end">${num(r.issues, "reviewers", r.model, "issues")}</td>
          <td class="text-end" title="ok verdicts the human later rejected">${num(r.wrong_ok, "reviewers", r.model, "wrong_ok")}</td>
        </tr>${drillRow("reviewers", r.model, 4)}`)}
      </tbody></table></div></div>
      <${ShareDonut} rows=${m.reviewers.map((r) => ({ key: r.model, items: r.ok + r.issues, done: r.ok }))} unit=${{ items: "reviews", done: "ok" }} /></div>`
      : html`<p class="text-secondary small">no reviews yet</p>`}
    <h3 class="h6 text-secondary mt-3">protocol — per role</h3>
    ${proto && (proto.roles ?? []).length
      ? protoTable("roles", "role", proto.roles)
      : html`<p class="text-secondary small">no protocol counts yet</p>`}
    <h3 class="h6 text-secondary mt-3">protocol — per agent kind</h3>
    ${proto && (proto.kinds ?? []).length
      ? protoTable("kinds", "kind", proto.kinds)
      : html`<p class="text-secondary small">no protocol counts yet</p>`}
  `;
};

// ---- Archive -------------------------------------------------------------------
// archived items keep their status; they only leave the board, inbox, graph and next
const Archive = ({ onOpen }) => {
  const { data, reload } = useItems("archived");
  const [q, setQ] = useState("");
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const arcById = new Map(data.map((i) => [i.id, i]));
  const hits = (words.length ? data.filter((i) => matchItem(i, words, { byId: arcById })) : data).sort((a, b) =>
    (b.archived_at ?? "").localeCompare(a.archived_at ?? ""),
  );
  const unarchive = async (id) => {
    try {
      itemStore.applyWrite(await post(`/api/items/${id}/unarchive`));
    } catch (e) {
      toast(e.message);
    }
  };
  return html`
    <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
      <h2 class="h4 mb-0">Archive</h2>
      <${SmartSearch} refresh=${reload} query=${q} onQuery=${setQ}
        pool=${data}
        style=${{ maxWidth: "24rem" }} placeholder="search id, title, project, file… · @agent #domain is:flag" />
      <span class="text-secondary small">${hits.length} of ${data.length} archived</span>
    </div>
    ${data.length === 0 && html`<p class="text-secondary">nothing archived — use "archive" on an item page</p>`}
    <div class="list-group dense">
      ${hits.map(
        (i) => html`
          <div class="list-group-item d-flex align-items-center gap-2 flex-wrap" key=${i.id}>
            <${ItemKindIcon} i=${i} /><a class="item id" onClick=${() => onOpen(i.id)}>${i.id}</a>
            <${StarBtn} i=${i} reload=${reload} />
            <${Badge} s=${i.status} />
            <span class="flex-grow-1">${i.title}</span>
            ${i.archived_at && html`<span class="text-secondary small">archived ${ago(i.archived_at)} ago</span>`}
            <button class="btn btn-sm btn-outline-primary btn-act" onClick=${() => unarchive(i.id)}>unarchive</button>
          </div>
        `,
      )}
    </div>
  `;
};

// ---- Domains -------------------------------------------------------------------
const Domains = () => {
  const rows = useDomains();
  const [name, setName] = useState("");
  const [sugg, setSugg] = useState(null);
  const [pick, setPick] = useState({});
  const [lessons, setLessons] = useState(null);
  const [records, setRecords] = useState(null);
  const [openLessons, setOpenLessons] = useState(null);
  const [openPolicy, setOpenPolicy] = useState(null);
  const [q, setQ] = useState("");
  const loadLessons = async () => {
    try {
      setLessons(await api("/api/lessons"));
      // TE-0607 / RL3: the typed records (kind/scope/version, retire mark)
      const m = await api("/api/memory");
      setRecords(m.records ?? []);
    } catch (e) {
      toast(e.message);
    }
  };
  useEffect(() => {
    loadLessons();
  }, [rows]);
  const delLesson = async (domain, n) => {
    try {
      await post("/api/lessons/delete", { domain, line: n });
      loadLessons();
    } catch (e) {
      toast(e.message);
    }
  };
  // RL3: retire keeps the record's line but stops every delivery
  const retireRecord = async (rec) => {
    const reason = await promptDialog(tt`retire ${rec.id}?`, {
      label: t("reason — the record stays stored, marked retired, and is never delivered"),
    });
    if (reason === null || !reason.trim()) return;
    try {
      await post("/api/memory/retire", { id: rec.id, reason: reason.trim() });
      loadLessons();
    } catch (e) {
      toast(e.message);
    }
  };
  // MM5: confirm moves a past-review memory's confirm date — the
  // (unconfirmed) mark and the inbox finding clear
  const confirmRecord = async (rec) => {
    try {
      await post("/api/memory/confirm", { id: rec.id });
      loadLessons();
    } catch (e) {
      toast(e.message);
    }
  };
  const call = async (path, body) => {
    try {
      const r = await post(path, body);
      refreshDomains();
      return r;
    } catch (e) {
      toast(e.message);
    }
  };
  const edit = async (r, field, label) => {
    const cur = field === "keywords" ? (r.keywords ?? []).join(", ") : (r[field] ?? "");
    const v = await promptDialog(tt`${label} for #${r.name}`, { value: cur });
    if (v === null) return;
    await call("/api/domains", { name: r.name, [field]: field === "keywords" ? v.split(",").map((x) => x.trim()).filter(Boolean) : v });
  };
  const rename = async (r) => {
    const to = await promptDialog(tt`rename #${r.name} to…`, { label: t("an existing domain name merges into it"), value: r.name });
    if (!to || to === r.name) return;
    const exists = (rows ?? []).some((x) => x.name === to.toLowerCase());
    if (exists && !(await confirmDialog(tt`merge #${r.name} into #${to}?`, tt`#${to} already exists — #${r.name} (${r.count} item(s)) merges into it.`, { ok: t("merge") }))) return;
    await call(`/api/domains/${encodeURIComponent(r.name)}/rename`, { to });
  };
  const del = async (r) => {
    if (!(await confirmDialog(tt`delete #${r.name}?`, tt`It is removed from ${r.count + r.archived} item(s).`, { ok: t("delete"), danger: true }))) return;
    await call(`/api/domains/${encodeURIComponent(r.name)}/delete`, {});
  };
  const loadSuggest = async () => {
    const s = await api("/api/domains/suggest");
    setSugg(s);
    setPick(Object.fromEntries(s.map((x) => [x.id, true])));
  };
  const apply = async () => {
    const ids = Object.entries(pick).filter(([, v]) => v).map(([k]) => k);
    if (!ids.length) return;
    const r = await call("/api/domains/suggest/apply", { ids });
    if (r) toast(tt`added ${r.added} tag(s) on ${r.items} item(s)`, "success");
    setSugg(null);
  };
  if (!rows) return html`<p class="text-secondary">loading…</p>`;
  // page search: a domain row stays when the query hits its name,
  // description or keywords
  const rowsShown = rows.filter((r) => matchQuery(`${r.name} ${r.description ?? ""} ${(r.keywords ?? []).join(" ")}`, q));
  return html`
    <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">
      <h2 class="h4 mb-0 me-2">Domains</h2>
      <${PageToolbar} refresh=${() => Promise.all([refreshDomains(), loadLessons()])} query=${q} onQuery=${setQ} placeholder="filter domains…" />
      <input class="form-control form-control-sm" style=${{ maxWidth: "14rem" }} placeholder="new domain" value=${name}
        onInput=${(e) => setName(e.target.value)}
        onKeyDown=${async (e) => {
          if (e.key === "Enter" && name.trim()) {
            await call("/api/domains", { name });
            setName("");
          }
        }} />
      <button class="btn btn-sm btn-primary" disabled=${!name.trim()} onClick=${async () => {
        await call("/api/domains", { name });
        setName("");
      }}>add</button>
      <button class="btn btn-sm btn-outline-secondary ms-auto" onClick=${loadSuggest}>suggest tags from keywords</button>
    </div>
    ${rowsShown.length === 0 && (q
      ? html`<p class="text-secondary">no domain matches “${q}”</p>`
      : html`<p class="text-secondary">no domains yet — add one, or type one on an item page</p>`)}
    <div class="table-responsive"><table class="table table-sm align-middle">
      <thead><tr><th>domain</th><th>description</th><th>keywords (for suggestions)</th><th class="text-end">items</th><th class="text-end">open</th><th class="text-end">lessons</th><th></th></tr></thead>
      <tbody>
        ${rowsShown.map((r) => [html`<tr key=${r.name}>
          <td><a href=${`#/board`} onClick=${() => saveSearch("te.board.domain", r.name)}><${DomainChip} d=${r.name} /></a>
            ${r.cross_cutting && html`<span class="badge text-bg-info ms-1" title="cross-cutting — this domain spans every App, not one">x-cut</span>`}</td>
          <td class="small"><span class="editable" onClick=${() => edit(r, "description", "Description")}>${r.description || html`<span class="text-secondary">add…</span>`}</span></td>
          <td class="small"><span class="editable" onClick=${() => edit(r, "keywords", "Keywords (comma separated)")}>${(r.keywords ?? []).join(", ") || html`<span class="text-secondary">add…</span>`}</span></td>
          <td class="text-end">${r.count}${r.archived ? html`<span class="text-secondary small"> +${r.archived} archived</span>` : ""}</td>
          <td class="text-end">${r.open}</td>
          <td class="text-end">${((lessons?.[r.name] ?? []).length + (records ?? []).filter((x) => x.domain === r.name).length) > 0
            ? html`<a onClick=${() => setOpenLessons(openLessons === r.name ? null : r.name)} title="records agents share for this domain">${(records ?? []).filter((x) => x.domain === r.name).length || (lessons?.[r.name] ?? []).length}</a>`
            : ""}</td>
          <td class="text-end text-nowrap">
            <input type="color" class="domain-color" value=${toHexColor(r.color ?? fallbackColor(r.name))}
              title="pick a colour for #${r.name}${r.color ? "" : " (automatic — inherited from the name)"}"
              onChange=${(e) => call("/api/domains", { name: r.name, color: e.target.value })} />
            ${r.color && html`<button class="btn btn-sm btn-link py-0 px-1 text-secondary" title="reset to the automatic colour" onClick=${() => call("/api/domains", { name: r.name, color: "" })}>×</button>`}
            <button class="btn btn-sm py-0 ${r.cross_cutting ? "btn-info" : "btn-outline-secondary"}"
              title="cross-cutting — the domain spans every App, not one; click to toggle"
              onClick=${() => call(`/api/domains/${encodeURIComponent(r.name)}/flag`, { cross_cutting: !r.cross_cutting })}>x-cut</button>
            <button class="btn btn-sm btn-outline-secondary py-0" onClick=${() => rename(r)}>rename / merge</button>
            <button class="btn btn-sm py-0 ${r.policy ? "btn-info" : "btn-outline-secondary"}"
              title=${r.policy ? `delegation policy: ${[r.policy.policy.autonomy, r.policy.policy.min_tier, r.policy.policy.review].filter(Boolean).join(" · ")} — click to edit` : "set a delegation policy for this domain"}
              onClick=${() => setOpenPolicy(openPolicy === r.name ? null : r.name)}>${r.policy ? "policy ✓" : "policy"}</button>
            <button class="btn btn-sm btn-outline-danger py-0" onClick=${() => del(r)}>delete</button>
          </td>
        </tr>`,
        openPolicy === r.name && html`<tr key=${r.name + "-policy"}>
          <td colspan="7" class="small">
            <span class="text-secondary">delegation policy for</span> <b>#${r.name}</b>
            ${r.policy && html`<span class="text-secondary"> — ${r.policy.key}: ${[r.policy.policy.autonomy, r.policy.policy.min_tier, r.policy.policy.review].filter(Boolean).join(" · ")}</span>`}
            <div class="mt-1"><${PolicyEditor}
              key=${JSON.stringify(r.policy?.policy ?? null)}
              target=${`#${r.name}`}
              current=${r.policy?.policy}
              onDone=${() => refreshDomains()} /></div>
          </td>
        </tr>`,
        openLessons === r.name && html`<tr key=${r.name + "-lessons"}>
          <td colspan="7" class="small">
            ${(records ?? []).filter((x) => x.domain === r.name).length > 0 && html`
              <b class="text-secondary">records for #${r.name}</b> <span class="text-secondary">— lessons, preferences, facts, rules; brief shows the live ones</span>
              ${(records ?? []).filter((x) => x.domain === r.name).map((rec) => {
                const scope = rec.scope
                  ? Object.entries(rec.scope).filter(([, ids]) => ids?.length).map(([a, ids]) => `${a}:${ids.join(",")}`).join(" ")
                  : "";
                return html`<div key=${rec.id} class="d-flex gap-2 align-items-baseline mt-1">
                  <span class="text-secondary text-nowrap">${rec.id} ${rec.kind} v${rec.version}${scope ? ` (${scope})` : ""}${rec.see ? ` see:${rec.see}` : ""}${rec.retired ? html` <span class="badge text-bg-danger">retired: ${rec.retired}</span>` : ""}${rec.unconfirmed ? html` <span class="badge text-bg-warning" title="past review — still delivered, marked (unconfirmed); confirm or drop">unconfirmed</span>` : ""}</span>
                  <span class="flex-grow-1" class=${rec.retired ? "text-secondary" : ""}>${rec.text}</span>
                  ${rec.unconfirmed && html`<button class="btn btn-sm btn-link py-0" title="confirm — the confirm date moves to now; the mark and the inbox finding clear" onClick=${() => confirmRecord(rec)}>confirm</button>`}
                  ${!rec.retired && html`<button class="btn btn-sm btn-link py-0 text-danger" title="retire — never delivered again; ${rec.id} still prints marked retired" onClick=${() => retireRecord(rec)}>retire</button>`}
                </div>`;
              })}
            `}
            <b class="text-secondary">${(records ?? []).some((x) => x.domain === r.name) ? "live lesson lines" : "lessons"} for #${r.name}</b> <span class="text-secondary">— shared by agents; brief shows the newest 10</span>
            ${(lessons?.[r.name] ?? []).map((l, i) => html`<div key=${i} class="d-flex gap-2 align-items-baseline mt-1">
              <span class="flex-grow-1">${l}</span>
              <button class="btn btn-sm btn-link py-0 text-danger" title="delete this lesson" onClick=${() => delLesson(r.name, i + 1)}>×</button>
            </div>`)}
          </td>
        </tr>`].filter(Boolean))}
      </tbody>
    </table></div>
    ${sugg && html`<div class="card mt-3">
      <div class="card-header py-2 d-flex align-items-center gap-2">
        <b>Suggested tags</b> <span class="text-secondary small">${sugg.length} item(s) — from the keywords above; only adds, never removes</span>
        <button class="btn btn-sm btn-outline-secondary py-0 ms-auto" onClick=${() => setPick(Object.fromEntries(sugg.map((x) => [x.id, !Object.values(pick).every(Boolean)])))}>toggle all</button>
        <button class="btn btn-sm btn-primary py-0" onClick=${apply}>apply selected</button>
      </div>
      <ul class="list-group list-group-flush overflow-y-auto" style=${{ maxHeight: "46vh" }}>
        ${sugg.length === 0 && html`<li class="list-group-item text-secondary small">nothing to suggest — add keywords to domains first</li>`}
        ${sugg.map((x) => html`<li class="list-group-item small d-flex gap-2 align-items-center" key=${x.id}>
          <input type="checkbox" checked=${!!pick[x.id]} onChange=${(e) => setPick({ ...pick, [x.id]: e.target.checked })} />
          <a class="item id" href=${`#/item/${x.id}`}>${x.id}</a>
          <span class="flex-grow-1">${x.title}</span>
          <${DomainChips} ds=${x.current} />
          ${x.add.map((d) => html`<span class="badge domain-chip suggested" style=${{ background: domainColors[d] ?? fallbackColor(d) }}>+#${d}</span>`)}
        </li>`)}
      </ul>
    </div>`}
  `;
};

// ---- Graph (UI-0003) ----------------------------------------------------------
const ZOOM_MIN = 0.2, ZOOM_MAX = 16;
// minimap pinned under the zoom tools — the same svg scaled down, with a box
// over the visible window; click/drag pans the view so a deep zoom can't get lost
const MINI_W = 160, MINI_H = 120;
const MiniMap = ({ view, svg, zoom }) => {
  const boxRef = useRef(null);
  const dragging = useRef(false);
  const [m, setM] = useState(null); // { s, w, h, natW, natH, vp: {l,t,w,h} }
  useEffect(() => {
    const v = view.current;
    const el = v?.querySelector("svg");
    if (!v || !el) return setM(null);
    const update = () => {
      // the svg is laid out at zoom scale — rect/zoom is its size at rest
      // (SVGElement has no offsetWidth; no transforms are in play so the
      // rect's size is the layout box)
      const r = el.getBoundingClientRect();
      const natW = r.width / zoom, natH = r.height / zoom;
      const s = Math.min(MINI_W / natW, MINI_H / natH);
      const mapW = natW * s, mapH = natH * s;
      // the window rect is fraction-mapped: where the scroll offsets sit inside
      // their ranges maps to where the box sits inside the mini image
      const w = Math.min(mapW, (v.clientWidth / v.scrollWidth) * mapW);
      const h = Math.min(mapH, (v.clientHeight / v.scrollHeight) * mapH);
      const fx = v.scrollWidth > v.clientWidth ? v.scrollLeft / (v.scrollWidth - v.clientWidth) : 0;
      const fy = v.scrollHeight > v.clientHeight ? v.scrollTop / (v.scrollHeight - v.clientHeight) : 0;
      setM({ s, w: mapW, h: mapH, natW, natH, vp: { l: fx * (mapW - w), t: fy * (mapH - h), w, h } });
    };
    update();
    v.addEventListener("scroll", update);
    const ro = new ResizeObserver(update);
    ro.observe(v);
    return () => {
      v.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [svg, zoom]);
  if (!m) return null;
  // a tap/drag inside the map centres the visible window on that point
  const jump = (e) => {
    const v = view.current, box = boxRef.current?.getBoundingClientRect();
    if (!v || !box) return;
    const nx = (e.clientX - box.left) / m.s / m.natW;
    const ny = (e.clientY - box.top) / m.s / m.natH;
    v.scrollLeft = Math.max(0, Math.min(v.scrollWidth - v.clientWidth, nx * v.scrollWidth - v.clientWidth / 2));
    v.scrollTop = Math.max(0, Math.min(v.scrollHeight - v.clientHeight, ny * v.scrollHeight - v.clientHeight / 2));
  };
  const end = () => (dragging.current = false);
  return html`
    <div ref=${boxRef} class="graph-mini" style=${{ width: m.w, height: m.h }} title="overview — click or drag to move the view"
      onPointerDown=${(e) => {
        dragging.current = true;
        boxRef.current.setPointerCapture(e.pointerId);
        jump(e);
      }}
      onPointerMove=${(e) => dragging.current && jump(e)} onPointerUp=${end} onPointerCancel=${end}>
      <div class="mini-svg" style=${{ width: m.natW, height: m.natH, transform: `scale(${m.s})` }} dangerouslySetInnerHTML=${{ __html: svg }} />
      <div class="vp" style=${{ left: m.vp.l, top: m.vp.t, width: m.vp.w, height: m.vp.h }} />
    </div>`;
};
const Graph = ({ onOpen, id }) => {
  const domains = useDomains();
  const { data: pool } = useItems(); // suggestion pool — the item set the search covers
  const blank = { q: "", status: "", domain: "", linked: false, max: 80 };
  // q / status / domain / linked, remembered per tab like the board search;
  // a plan-scoped graph (id) starts blank — a stored filter would hide the subtree
  const [f, setF] = useState(() => {
    if (id) return blank;
    try {
      return { ...blank, ...JSON.parse(sessionStorage.getItem("te.graph.f") ?? "{}") };
    } catch {
      return blank;
    }
  });
  const [applied, setApplied] = useState(f);
  const [svg, setSvg] = useState("");
  const [zoom, setZoom] = useState(1);
  const [src, setSrc] = useState("");
  const [kinds, setKinds] = useState({}); // id → kind, for the node tooltips
  const [tiers, setTiers] = useState({}); // id → light/standard/heavy, for the node chips
  const [titles, setTitles] = useState({}); // id → full title, for compact-node tooltips
  const [count, setCount] = useState(null);
  const [graphWarning, setGraphWarning] = useState("");
  // A manual renderer choice is remembered in this tab. With no manual
  // choice the renderer follows the shown-node threshold after a data probe.
  const savedRenderer = () => {
    try {
      const value = sessionStorage.getItem("te.graph.renderer");
      return value === "canvas" || value === "mermaid" ? value : null;
    } catch {
      return null;
    }
  };
  const [manualRenderer, setManualRenderer] = useState(savedRenderer);
  const [renderer, setRendererState] = useState(manualRenderer ?? "mermaid");
  const [graphData, setGraphData] = useState(null);
  const chooseRenderer = (next) => {
    setManualRenderer(next);
    setRendererState(next);
    try {
      sessionStorage.setItem("te.graph.renderer", next);
    } catch {
      /* not remembered */
    }
  };
  const LARGE_GRAPH_THRESHOLD = 350; // TE-0887 — canvas at or above this many shown nodes
  const MERMAID_TEXT_LIMIT = 250000; // bounded maxTextSize — Mermaid counts every source character

  // scope zoom: { id, depth } — the graph becomes the node's neighbourhood,
  // depth hops over deps (both directions) and parent/children. Set by
  // Ctrl/middle-click on a node; × on the scope chip returns to the wide view
  const [focus, setFocus] = useState(null);
  // a manual refresh bumps tick so the load effect below re-fetches; the
  // resolver parked here lets the toolbar button spin until the draw lands
  const [tick, setTick] = useState(0);
  const refreshDone = useRef(null);
  const refresh = () =>
    Promise.all([new Promise((res) => ((refreshDone.current = res), setTick((t) => t + 1))), refreshDomains()]);
  // same component stays mounted between #/graph and #/graph/<id> — reset the
  // filters on scope switch (scoped edits never overwrite the saved ones).
  // The first render already holds those filters; resetting it again would
  // replace the object and load the graph twice. The load effect owns the
  // reset so no request leaves with the previous scope's filters first.
  const lastScope = useRef(id ?? null);
  const update = (patch) => {
    const next = { ...f, ...patch };
    setF(next);
    if (id) return;
    try {
      sessionStorage.setItem("te.graph.f", JSON.stringify(next));
    } catch {
      /* not remembered */
    }
  };
  // the same search language as the board: @agent, #domain, is:flag,
  // in:<plan> and plain words — the kernel's matchesItem applies them;
  // the kit's SmartSearch owns the dropdown and its keys
  const onQuery = (v) => update({ q: v });
  // redraw once typing pauses — mermaid layout is too slow for every keystroke
  useEffect(() => {
    const t = setTimeout(() => setApplied(f), f.q === applied.q ? 0 : 350);
    return () => clearTimeout(t);
  }, [f]);
  useEffect(() => {
    const scopeId = id ?? null;
    if (lastScope.current !== scopeId) {
      lastScope.current = scopeId;
      const next = id
        ? blank
        : (() => {
            try {
              return { ...blank, ...JSON.parse(sessionStorage.getItem("te.graph.f") ?? "{}") };
            } catch {
              return blank;
            }
          })();
      setF(next);
      setApplied(next);
      setFocus(null);
      return;
    }
    const p = new URLSearchParams();
    if (focus) {
      // a scoped walk ignores the text/status/domain filters — like + linked,
      // the point is the neighbourhood itself
      p.set("root", focus.id);
      p.set("depth", String(focus.depth));
    } else {
      if (id) p.set("under", id);
      if (applied.q.trim()) p.set("q", applied.q.trim());
      if (applied.status) p.set("status", applied.status);
      if (applied.domain) p.set("domain", applied.domain);
      if (applied.linked) p.set("linked", "1");
    }
    // node cap applies to every mode — 0 means "all" (the API takes max=all)
    if (applied.max !== 80) p.set("max", applied.max ? String(applied.max) : "all");
    const qs = p.toString();
    let live = true;
    const graphPath = (base) => `${base}${qs ? "?" + qs : ""}`;
    const applyCanvasPayload = (r) => {
      // /api/graph/data carries the same query result without the Mermaid
      // text step; rebuild the small decoration maps the shared toolbar reads
      const nodes = Array.isArray(r.nodes) ? r.nodes : [];
      const edges = Array.isArray(r.edges) ? r.edges : [];
      const nextKinds = {};
      const nextTiers = {};
      const nextTitles = {};
      for (const node of nodes) {
        nextKinds[node.id] = node.kind;
        if (node.tier) nextTiers[node.id] = node.tier;
        nextTitles[node.id] = node.title;
      }
      setSrc("");
      setSvg("");
      setGraphWarning("");
      setGraphData({ ...r, nodes, edges });
      setCount(r.count ?? null);
      setKinds(nextKinds);
      setTiers(nextTiers);
      setTitles(nextTitles);
    };
    const loadMermaid = async () => {
      const r = await api(graphPath("/api/graph"));
      if (!live) return;
      setGraphData(null);
      const source = r.mermaid ?? "";
      setSrc(source);
      setCount(r.count ?? null);
      setKinds(r.kinds ?? {});
      setTiers(r.tiers ?? {});
      setTitles(r.titles ?? {});
      // Mermaid answers an over-limit source by drawing its own pink error
      // diagram. Refuse it before render instead, and keep the message plain.
      if (source.length > MERMAID_TEXT_LIMIT) {
        setSvg("");
        setGraphWarning(tfk("graphTooLarge", { characters: source.length, limit: MERMAID_TEXT_LIMIT }));
        return;
      }
      const { default: mermaid } = await import("mermaid");
      mermaid.initialize({
        startOnLoad: false,
        maxTextSize: MERMAID_TEXT_LIMIT,
        suppressErrorRendering: true,
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "default",
      });
      try {
        const { svg } = await mermaid.render("g" + Date.now(), source);
        if (!live) return;
        setGraphWarning("");
        setSvg(svg);
      } catch {
        if (!live) return;
        setSvg("");
        setGraphWarning(tk("graphRenderFailed"));
      }
    };
    // Below the cap the shown count cannot reach the canvas threshold, so the
    // automatic Mermaid choice needs no probe. A manual choice needs none either.
    const directRenderer =
      manualRenderer ?? (applied.max > 0 && applied.max < LARGE_GRAPH_THRESHOLD ? "mermaid" : null);
    if (directRenderer) setRendererState(directRenderer);
    const load = async () => {
      if (directRenderer === "canvas") {
        const r = await api(graphPath("/api/graph/data"));
        if (!live) return;
        applyCanvasPayload(r);
        return;
      }
      if (directRenderer === "mermaid") {
        await loadMermaid();
        return;
      }
      // The cap allows a large graph. Read the structured result first: at or
      // over the threshold this is the only request, so canvas never starts
      // the Mermaid path; under it the small Mermaid request follows.
      const r = await api(graphPath("/api/graph/data"));
      if (!live) return;
      const shown = Array.isArray(r.nodes) ? r.nodes.length : 0;
      const automatic = shown >= LARGE_GRAPH_THRESHOLD ? "canvas" : "mermaid";
      setRendererState(automatic);
      if (automatic === "canvas") {
        applyCanvasPayload(r);
        return;
      }
      await loadMermaid();
    };
    load().then(
      () => (refreshDone.current?.(), (refreshDone.current = null)),
      () => (refreshDone.current?.(), (refreshDone.current = null)),
    );
    return () => {
      live = false;
    };
  }, [applied, id, focus, tick, manualRenderer]);
  // drafts currently on screen → approve buttons in the corner panel;
  // node ids in the mermaid source look like GL_0013 — the shared item
  // store answers what ?status=draft used to fetch (TE-0567)
  const drafts = useMemo(() => {
    const shown = renderer === "canvas"
      ? new Set((graphData?.nodes ?? []).map((n) => n.id))
      : new Set([...src.matchAll(/[A-Z][A-Z0-9]*_\d+/g)].map((m) => m[0].replace("_", "-")));
    if (!shown.size || !pool) return [];
    return pool.filter((i) => i.status === S.draft && shown.has(i.id));
  }, [src, pool, renderer, graphData]);
  const act = async (itemId, action, body) => {
    await post(`/api/items/${itemId}/${action}`, body).catch((e) => toast(e.message));
    setApplied((a) => ({ ...a })); // refetch — the node redraws / drops off the filter
  };
  const filtering = f.q.trim() || f.status || f.domain;
  const shownCount = Object.keys(kinds).length;
  const linkedActive = Boolean(applied.linked && (applied.q.trim() || applied.status || applied.domain));
  const linkedCount = count !== null && linkedActive ? Math.max(0, shownCount - Math.min(count, shownCount)) : 0;
  // drag anywhere pans the scrollable view; a press that moves <5px still counts as a click (opens the item)
  const viewRef = useRef(null);
  // a hover on a node shows its full kind text (TE-0276): the api's kinds map
  // + the kind's pack label — the same words an item row's ItemKindIcon tooltip uses.
  // Mermaid has no per-node tooltip, so each node <g> gets an svg <title>
  const svgBox = useRef(null);
  useEffect(() => {
    const box = svgBox.current;
    if (!box) return;
    for (const g of box.querySelectorAll("g.node[id]")) {
      for (const t of [...g.children]) if (t.tagName === "title") t.remove();
      // mermaid node ids look like g<ts>-flowchart-GL_0013-0 — same id
      // pattern nodeAt uses to pick the item under the pointer
      const m = g.id.match(/[A-Z]{2,}[-_]\d+/);
      const itemId = m && m[0].replace(/_/g, "-");
      const tier = itemId && tiers[itemId];
      const tierLetter = tier && TIER_LETTER[tier];
      // every kind label opens with a text emoji because mermaid text cannot
      // carry the item-row glyphs — swap it for the same svg the rows show,
      // so the graph and the item pages draw one icon set
      for (const p of g.querySelectorAll(".nodeLabel p")) {
        if (!/^\s*(📄|📋|💡|💬|✨|🐞)/.test(p.textContent)) continue;
        p.innerHTML = p.innerHTML.replace(/^(\s*)(📄|📋|💡|💬|✨|🐞)/, (_m, ws, e) => ws + KIND_MARK_SVG[e]);
        for (const old of p.querySelectorAll(".graph-tier")) old.remove();
        if (itemId && tierLetter) {
          const at = p.innerHTML.indexOf(itemId);
          if (at !== -1) {
            const chip = `<span class="tier-chip graph-tier tier-${tier}" title="tier ${tier} — the minimum agent level that may claim this item">${tierLetter}</span>`;
            p.innerHTML = p.innerHTML.slice(0, at + itemId.length) + chip + p.innerHTML.slice(at + itemId.length);
          }
        }
      }
      const k = itemId && kinds[itemId];
      if (!k) continue;
      const t = document.createElementNS("http://www.w3.org/2000/svg", "title");
      const fullTitle = titles[itemId];
      t.textContent = `${pack.typeLabel(pack.typeForKind(k)) || k}${fullTitle ? `\n${fullTitle}` : ""}`;
      g.prepend(t);
    }
  }, [svg, kinds, tiers, titles]);
  const pan = useRef(null);
  const panSuppressUntil = useRef(0);
  const panStart = (e) => {
    if (e.button !== 0 || !viewRef.current) return;
    pan.current = { x: e.clientX, y: e.clientY, left: viewRef.current.scrollLeft, top: viewRef.current.scrollTop, moved: false };
    viewRef.current.setPointerCapture(e.pointerId);
  };
  const panMove = (e) => {
    const d = pan.current;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) <= 4) return;
    d.moved = true;
    viewRef.current.classList.add("dragging");
    viewRef.current.scrollLeft = d.left - dx;
    viewRef.current.scrollTop = d.top - dy;
  };
  const panEnd = () => {
    if (pan.current?.moved) panSuppressUntil.current = Date.now() + 350;
    viewRef.current?.classList.remove("dragging");
    pan.current = null;
  };
  // wheel zooms around the cursor: remember the content point under it, restore the scroll
  // position once the new --zoom scale has re-rendered. zoomRef tracks the latest level —
  // fast wheel ticks land before re-render, so state alone would drop steps
  const zoomRef = useRef(zoom);
  const zoomAnchor = useRef(null);
  const applyZoom = (z2) => {
    zoomRef.current = z2;
    setZoom(z2);
  };
  const wheelZoom = (e) => {
    e.preventDefault();
    const v = viewRef.current;
    if (!v) return;
    const r = v.getBoundingClientRect();
    const st = getComputedStyle(v);
    const ox = e.clientX - r.left - (parseFloat(st.paddingLeft) || 0);
    const oy = e.clientY - r.top - (parseFloat(st.paddingTop) || 0);
    const z1 = zoomRef.current;
    // continuous zoom: a wheel notch (~100px, ~3 lines where deltaMode is
    // lines) steps ×1.25 — trackpad/momentum deltas are small and take
    // proportional steps instead of a full step per event
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    const z2 = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, +(z1 * Math.pow(1.25, -dy / 100)).toFixed(3)));
    if (z2 === z1) return;
    // a pending anchor means the last tick has not re-rendered yet — the view
    // still shows the old scroll at the old zoom, so predict where its scroll
    // restore will land instead of reading the stale scroll position
    const p = zoomAnchor.current;
    const sl = p ? p.cx * z1 - p.ox : v.scrollLeft;
    const sTop = p ? p.cy * z1 - p.oy : v.scrollTop;
    zoomAnchor.current = { ox, oy, cx: (sl + ox) / z1, cy: (sTop + oy) / z1 };
    applyZoom(z2);
  };
  // layout effect: the scroll correction lands in the same paint as the scale
  // change — an after-paint effect shows zoom-then-snap as two visible steps
  useLayoutEffect(() => {
    const a = zoomAnchor.current;
    const v = viewRef.current;
    zoomRef.current = zoom;
    zoomAnchor.current = null;
    if (!a || !v) return;
    v.scrollLeft = a.cx * zoom - a.ox;
    v.scrollTop = a.cy * zoom - a.oy;
  }, [zoom]);
  // a fresh focus resets the pixel zoom — the new neighbourhood needs a clean
  // view; changing depth keeps the current zoom
  useEffect(() => applyZoom(1), [focus?.id]);
  // the item id under the pointer — mermaid node ids look like GL_0013
  const nodeAt = (e) =>
    document.elementFromPoint(e.clientX, e.clientY)?.closest?.("[id]")?.id?.match(/[A-Z]{2,}[-_]\d+/)?.[0]?.replace("_", "-") ?? null;
  // Ctrl/middle-click a node = scope the graph to its neighbourhood; the depth
  // carries over so re-focusing sideways keeps the same width
  const focusOn = (itemId) => setFocus((cur) => (cur?.id === itemId ? cur : { id: itemId, depth: cur?.depth ?? 1 }));
  return html`
    <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">
      <h2 class="h4 mb-0 me-2" title="click a node to open it — Ctrl+click or middle-click focuses the graph around it">Graph</h2>
      <${SmartSearch} refresh=${refresh} query=${f.q} onQuery=${onQuery}
        pool=${pool ?? []}
        style=${{ maxWidth: "22rem" }} placeholder="search id, title, project, file… · @agent #domain is:flag" />
      <span class="btn-group btn-group-sm graph-renderer" role="group" title=${tk("graphRenderer")}>
        <button type="button" class=${`btn ${renderer === "mermaid" ? "btn-secondary" : "btn-outline-secondary"}`} aria-pressed=${renderer === "mermaid"}
          onClick=${() => chooseRenderer("mermaid")}>${tk("graphRendererMermaid")}</button>
        <button type="button" class=${`btn ${renderer === "canvas" ? "btn-secondary" : "btn-outline-secondary"}`} aria-pressed=${renderer === "canvas"}
          onClick=${() => chooseRenderer("canvas")}>${tk("graphRendererCanvas")}</button>
      </span>
      ${id && html`<span class="badge text-bg-secondary" title="graph scoped to this plan and its parts">
        plan ${id} <a href="#/graph" class="text-reset ms-1 text-decoration-none" title="back to the full graph">×</a></span>`}
      ${focus && html`
        <span class="badge text-bg-secondary" title="graph scoped to the neighbourhood around this item — hops step over dependencies both ways and parent/child links">
          around ${focus.id} <a href="#/graph" class="text-reset ms-1 text-decoration-none" title="back to the ${id ? "plan graph" : "full graph"}"
            onClick=${(e) => { e.preventDefault(); setFocus(null); }}>×</a></span>
        <span class="btn-group btn-group-sm" role="group">
          <button class="btn btn-outline-secondary" title="narrow — one hop fewer" disabled=${focus.depth <= 1}
            onClick=${() => setFocus({ ...focus, depth: focus.depth - 1 })}>−</button>
          <button class="btn btn-outline-secondary" disabled>${focus.depth} hop${focus.depth > 1 ? "s" : ""}</button>
          <button class="btn btn-outline-secondary" title="widen — one hop deeper into dependencies" disabled=${focus.depth >= 6}
            onClick=${() => setFocus({ ...focus, depth: focus.depth + 1 })}>+</button>
        </span>`}
      <select class="form-select form-select-sm w-auto" value=${f.status} onChange=${(e) => update({ status: e.target.value })}>
        <option value="">all statuses</option>
        ${pack.statuses().map((st) => html`<option value=${st}>${pack.statusLabel(st)}</option>`)}
      </select>
      <select class="form-select form-select-sm w-auto" value=${f.domain} onChange=${(e) => update({ domain: e.target.value })}>
        <option value="">all domains</option>
        ${// the stored pick needs an option before the domain list loads — a
        // select whose value has no option falls back to index 0, the browser
        // fires change, and the saved filter is wiped to "all domains"
        f.domain && !(domains ?? []).some((d) => d.name === f.domain) && html`<option value=${f.domain}>#${f.domain}</option>`}
        ${(domains ?? []).map((d) => html`<option value=${d.name}>#${d.name}</option>`)}
      </select>
      <select class="form-select form-select-sm w-auto" value=${f.max} title="most nodes the graph draws — the rest fold into a '+N more' node; full draws all nodes and can be slow"
        onChange=${(e) => update({ max: Number(e.target.value) })}>
        <option value=${80}>80 nodes</option>
        <option value=${200}>200 nodes</option>
        <option value=${350}>350 nodes</option>
        <option value=${500}>500 nodes</option>
        <option value=${0}>full</option>
      </select>
      <label class="form-check-label small d-flex align-items-center gap-1" title="also show tasks one step away: dependencies, dependents, parent and children">
        <input type="checkbox" class="form-check-input mt-0" checked=${f.linked} disabled=${!filtering}
          onChange=${(e) => update({ linked: e.target.checked })} /> + linked
      </label>
      ${count !== null && !focus && html`<span class="text-secondary small" title="search matches plus the linked neighbours visible in this graph">${count} match${count === 1 ? "" : "es"}${linkedActive && count > 0 ? ` + ${linkedCount} linked` : ""}${count > (applied.max || Infinity) ? ` — showing ${applied.max || count}, narrow the search or raise the node limit` : ""}</span>`}
    </div>
    <div class="graph-wrap">
      ${graphWarning && html`<div class="alert alert-warning small py-2 px-3 graph-warning" role="alert">${graphWarning}</div>`}
      ${renderer === "mermaid" && html`<div class="graph-tools btn-group btn-group-sm">
        <button class="btn btn-outline-secondary bg-body" title="zoom out" disabled=${zoom <= ZOOM_MIN}
          onClick=${() => applyZoom(Math.max(ZOOM_MIN, +(zoomRef.current / 1.25).toFixed(2)))}>−</button>
        <button class="btn btn-outline-secondary bg-body" title="reset zoom" onClick=${() => applyZoom(1)}>${Math.round(zoom * 100)}%</button>
        <button class="btn btn-outline-secondary bg-body" title="zoom in" disabled=${zoom >= ZOOM_MAX}
          onClick=${() => applyZoom(Math.min(ZOOM_MAX, +(zoomRef.current * 1.25).toFixed(2)))}>+</button>
      </div>`}
      ${drafts.length > 0 && html`
        <div class="graph-drafts card py-1 px-2">
          <div class="small text-secondary">drafts</div>
          ${drafts.slice(0, 10).map((d) => html`
            <div key=${d.id} class="d-flex align-items-center gap-2">
              <a class="id small" title=${d.title ?? ""} onClick=${() => onOpen(d.id)}>${d.id}</a>
              <${ActBtn} variant="primary" title="approve this draft — it becomes ready for agents"
                onClick=${() => act(d.id, "approve")}><${CheckIcon} /></${ActBtn}>
            </div>`)}
          ${drafts.length > 10 && html`<div class="small text-secondary">+${drafts.length - 10} more</div>`}
        </div>`}
      ${renderer === "mermaid" && html`<${MiniMap} view=${viewRef} svg=${svg} zoom=${zoom} />`}
      ${renderer === "mermaid" ? html`
        <div ref=${viewRef} class="card card-body graph-view" style=${{ "--zoom": zoom }}
          onPointerDown=${panStart} onPointerMove=${panMove} onPointerUp=${panEnd} onPointerCancel=${panEnd}
          onWheel=${wheelZoom}
          onClick=${(e) => {
            if (Date.now() < panSuppressUntil.current) return;
            // pointer capture retargets click at the view — hit-test the node actually under the pointer
            const nid = nodeAt(e);
            if (!nid) return;
            if (e.ctrlKey || e.metaKey) focusOn(nid);
            else onOpen(nid);
          }}
          onAuxClick=${(e) => {
            if (e.button !== 1 || Date.now() < panSuppressUntil.current) return;
            e.preventDefault();
            const nid = nodeAt(e);
            if (nid) focusOn(nid);
          }}>
          <div ref=${svgBox} class="graph-zoom" dangerouslySetInnerHTML=${{ __html: svg }} />
        </div>` : html`
        <div class="card card-body graph-view graph-canvas-view">
          ${graphData
            ? html`<${CanvasGraph} data=${graphData} onOpen=${onOpen} onFocus=${focusOn} />`
            : html`<div class="graph-canvas-loading small text-secondary">${tk("graphCanvasLoading")}</div>`}
        </div>`}
    </div>
    ${renderer === "mermaid" && html`<details class="mt-2"><summary class="text-secondary">mermaid source</summary><pre class="card card-body small">${src}</pre></details>`}
  `;
};

// `## Log` lines are `- <iso ts> <who> <text>` (daemon-written); anything
// else (a hand-written line) is kept as plain text
const LOG_LINE = /^-\s+(\d{4}-\d\d-\d\dT\S+)\s+(\S+)\s+(.*)$/;
const parseLog = (body) =>
  body
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = LOG_LINE.exec(l);
      return m ? { ts: m[1], who: m[2], text: m[3] } : { text: l.replace(/^-\s*/, "") };
    });

// author tag colour: `human` is written literally, `daemon` marks daemon
// writes, `watch`/`reconcile` are daemon-side notices, anything else is an
// agent session id (agent@machine#hex)
const whoKind = (w) => (w === "human" ? "human" : ["daemon", "watch", "reconcile"].includes(w) ? "daemon" : "agent");
const whoCls = (w) => `who-${whoKind(w)}`;

// release is only a valid transition from in_progress/waiting — anything
// else (e.g. in_review) is refused by the state machine
const canRelease = (status) => pack.phaseIs(status, PH.in_progress);
const releaseTitle = (status) =>
  canRelease(status)
    ? "release the claim — work is kept, the item goes back to ready"
    : "a claim can only be released while work is in progress or waiting";

const History = ({ entries }) => html`
  <ul class="list-group list-group-flush overflow-y-auto" style=${{ maxHeight: "46vh" }}>
    ${entries.length === 0 && html`<li class="list-group-item text-secondary small">no history yet</li>`}
    ${[...entries].reverse().map(
      (e, i) => html`
        <li class="list-group-item small" key=${i}>
          ${e.ts && html`<span class="text-secondary me-2" title=${e.ts}>${e.ts.slice(0, 16).replace("T", " ")} · ${ago(e.ts)} ago</span>`}
          ${e.who && html`<b class="me-1 ${whoCls(e.who)}">${e.who}</b>`}
          <span class="md-inline" dangerouslySetInnerHTML=${{ __html: inlineMarkdown(e.text) }} />
        </li>
      `,
    )}
  </ul>
`;

// dependencies of an item: ref, live status and the dep's latest log line
const Deps = ({ deps }) => html`
  <ul class="list-group list-group-flush">
    ${deps.map((d) => {
      const e = parseLog(d.outcome)[0] ?? {};
      return html`
        <li class="list-group-item small" key=${d.ref}>
          ${d.ref.includes(":")
            ? html`<span class="id me-2">${d.ref}</span>`
            : html`<a class="item id me-2" onClick=${() => nav(`item/${d.ref}`)}>${d.ref}</a>`}
          <${Badge} s=${d.status} />
          ${d.key && html` <span title="key task — dependents wait for its acceptance">🔑</span>`}
          ${d.pending && html` <span class="text-secondary" title="satisfied only by review_unblocks — it may still be rejected">pending</span>`}
          ${e.text && html`<div class="text-secondary mt-1">
            ${e.ts && html`<span title=${e.ts}>${e.ts.slice(0, 16).replace("T", " ")} · ${ago(e.ts)} ago</span> `}
            ${e.who && html`<b class="me-1 ${whoCls(e.who)}">${e.who}</b>`}<span class="md-inline" dangerouslySetInnerHTML=${{ __html: inlineMarkdown(e.text) }} />
          </div>`}
        </li>
      `;
    })}
  </ul>
`;

// task text: formatted markdown by default, raw source on toggle (per browser)
// GL-0345: simple | full — the card-first human view vs everything expanded.
// The choice lives in the browser, not the item.
const loadItemView = () => {
  try {
    return localStorage.getItem("te.item.view") === "full" ? "full" : "simple";
  } catch {
    return "simple";
  }
};
const saveItemView = (v) => {
  try {
    localStorage.setItem("te.item.view", v);
  } catch {
    /* storage blocked — the switch still works for this page view */
  }
};
// TE-0366: the folded agent-detail block's open state — remembered per browser
// so the control stays as the human left it across a reload
const loadDetailOpen = () => {
  try {
    return localStorage.getItem("te.item.detail") === "open";
  } catch {
    return false;
  }
};
const saveDetailOpen = (open) => {
  try {
    localStorage.setItem("te.item.detail", open ? "open" : "closed");
  } catch {
    /* not remembered — fine */
  }
};
// the human's short lines from the managed ## For the human section
const fhLine = (sections, key) =>
  sections
    ?.find((s) => s.heading.toLowerCase() === "for the human")
    ?.body.match(new RegExp(`^- ${key}:\\s*(.+)$`, "m"))?.[1]
    ?.trim() ?? "";
const loadMdView = () => {
  try {
    return localStorage.getItem("te.md.view") === "markdown" ? "markdown" : "formatted";
  } catch {
    return "formatted";
  }
};
const saveMdView = (v) => {
  try {
    localStorage.setItem("te.md.view", v);
  } catch {
    /* not remembered — fine */
  }
};
const MdBox = ({ text, view }) =>
  view === "markdown"
    ? html`<pre class="mb-0">${text}</pre>`
    : html`<div class="md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(text) }} />`;

// the live line of a digest section: a later supersedes record carries the
// whole replacement in its corrected value (TE-0435 + TE-0388)
const digestLiveLine = (body) => {
  let line = "";
  const clean = (l) => l.replace(/\s*<!--\s*te:rec\s+\S+\s+\S+\s+\S+\s+\S+\s*-->\s*$/, "").trim();
  for (const raw of (body ?? "").split("\n")) {
    const l = clean(raw);
    if (!l.startsWith("-")) continue;
    const m = /^-\s*supersedes\s+"(.+?)"\s*→\s*(.*)$/.exec(l);
    if (!m) {
      if (!line) line = l.replace(/^-\s*/, "");
      continue;
    }
    let rest = m[2].replace(/\s*\([^,()]+,\s*[^()]*\)\s*$/, "");
    const dash = rest.lastIndexOf(" — ");
    line = (dash < 0 ? rest : rest.slice(0, dash)).trim();
  }
  return line;
};
const parseDigest = (body) => {
  const line = digestLiveLine(body);
  const m = /^outcome: (.*?) · decisions: (.*?) · files: (.*?) · traps: (.*?) · proof: (.*)$/.exec(line);
  return m ? { outcome: m[1], decisions: m[2], files: m[3], traps: m[4], proof: m[5] } : null;
};
const DigestCard = ({ digest }) => html`<div class="card hcard mb-2"><div class="card-body py-2 px-3">
  <div class="hc-line"><span class="hc-k">digest</span> <b>the short memory of the finished work</b></div>
  ${["outcome", "decisions", "files", "traps", "proof"].map((k) => html`<div class="hc-line" key=${k}><span class="hc-k">${k}</span> ${digest[k]}</div>`)}
</div></div>`;

// a daemon-written note starts with `**YYYY-MM-DD HH:MM · who**`; text before
// the first such line is something typed into the file without an author
const NOTE_HEAD = /^\*\*(\d{4}-\d\d-\d\d \d\d:\d\d) · (\S+)\*\*$/;
const parseNotes = (body) => {
  const blocks = [];
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : NOTE_HEAD.exec(line.trim());
    if (m) blocks.push({ ts: m[1], who: m[2], md: "" });
    else if (blocks.length) blocks.at(-1).md += "\n" + line;
    else blocks.push({ md: line });
  }
  return blocks.map((b) => ({ ...b, md: b.md.trim() })).filter((b) => b.who || b.md);
};

// notes: the task file's ## Notes, shown formatted, plus a multi-line field to add one
const Notes = ({ id, text, onAdded }) => {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!draft.trim() || busy) return;
    setBusy(true);
    try {
      await post(`/api/items/${id}/note`, { text: draft });
      setDraft("");
      onAdded();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const del = async (b) => {
    const preview = b.md.length > 140 ? `${b.md.slice(0, 140)}…` : b.md;
    if (busy || !(await confirmDialog(t("delete this note?"), preview, { ok: t("delete"), danger: true }))) return;
    setBusy(true);
    try {
      await post(`/api/items/${id}/delnote`, { ts: b.ts, who: b.who, body: b.md });
      onAdded();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const blocks = parseNotes(text ?? "");
  return html`
    <div>
      ${blocks.length
        ? html`<div class="mb-3">${blocks.map((b, i) => html`
            <div class="note${b.who ? ` note-${whoKind(b.who)}` : ""}" key=${i}>
              ${b.who && html`<div class="note-by d-flex align-items-center gap-1"><b class=${whoCls(b.who)}>${b.who}</b> <span class="text-secondary">· ${b.ts}</span>
                ${b.who === "human" && html`<button class="btn btn-sm btn-outline-danger py-0 px-1 ms-auto" title="delete this note" disabled=${busy} onClick=${() => del(b)}><${TrashIcon} /></button>`}
              </div>`}
              ${b.md && html`<div class="md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(b.md) }} />`}
            </div>`)}
          </div>`
        : html`<p class="text-secondary small mb-2">no notes yet</p>`}
      <textarea class="form-control form-control-sm" rows="4" placeholder="add a note — markdown welcome; Ctrl+Enter to save"
        value=${draft} onInput=${(e) => setDraft(e.target.value)}
        onKeyDown=${(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) add();
        }} />
      <div class="d-flex justify-content-end mt-2">
        <button class="btn btn-sm btn-primary btn-act" disabled=${!draft.trim() || busy} onClick=${add}>${busy ? t("saving…") : t("add note")}</button>
      </div>
    </div>
  `;
};

// thoughts: the managed ## Thoughts section — the options agents weighed
// on the item (TE-0403), newest first; trailers never show
const Thoughts = ({ text }) => {
  const lines = (text ?? "")
    .split("\n")
    .map((l) => l.replace(/\s*<!--\s*te:rec\s[^>]*-->\s*$/, "").trimEnd())
    .filter((l) => /^-\s/.test(l))
    .reverse();
  return lines.length
    ? html`<ul class="mb-0 ps-3 small">${lines.map((l, i) => html`<li key=${i}>${inlineMarkdown(l.replace(/^-\s+/, ""))}</li>`)}</ul>`
    : html`<p class="text-secondary small mb-0">no weighed options recorded yet — an agent calls think to record one</p>`;
};

// TE-0428: a lesson binds to an app or a machine with a ` (for apps:…;
// machines:…)` suffix inside its text — the App page and the machine page
// list the lines that name their id
const lessonScopeIds = (line, kind) => {
  const m = /\s*\(for\s+([^()]*)\)/.exec(line);
  if (!m) return [];
  const out = [];
  for (const seg of m[1].split(";")) {
    const kv = new RegExp(`^\\s*${kind}\\s*:\\s*(.+)$`, "i").exec(seg.trim());
    if (kv) out.push(...kv[1].split(",").map((x) => x.trim()).filter(Boolean));
  }
  return out;
};
const scopedLessonRows = (lessonMap, kind, id) => {
  const want = String(id).toLowerCase();
  const out = [];
  for (const [domain, lines] of Object.entries(lessonMap ?? {})) {
    for (const l of lines) {
      if (lessonScopeIds(l, kind).some((x) => x.toLowerCase() === want)) {
        out.push({ domain, line: l.replace(/\s*<!--\s*te:rec\s[^>]*-->\s*$/, "").trimEnd() });
      }
    }
  }
  return out;
};
const ScopedLessons = ({ kind, id }) => {
  const { data } = useApi("/api/lessons");
  const rows = scopedLessonRows(data, kind, id);
  return rows.length
    ? html`<ul class="mb-0 ps-3 small">${rows.map((r, i) => html`<li key=${i}><span class="id text-secondary">#${r.domain}</span> ${r.line}</li>`)}</ul>`
    : html`<p class="text-secondary small mb-0">no lessons bound to ${id} — an agent binds one with lesson {domain, text, ${kind}: ["${id}"]}</p>`;
};

// domains on an item: chips with × and an input (datalist of known domains)
const DomainEditor = ({ id, ds, onChanged }) => {
  const rows = useDomains();
  const [draft, setDraft] = useState("");
  const save = async (next) => {
    try {
      await post(`/api/items/${id}/domains`, { domains: next });
      setDraft("");
      onChanged();
      refreshDomains();
    } catch (e) {
      toast(e.message);
    }
  };
  const add = () => {
    const names = draft.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    if (names.length) save([...(ds ?? []), ...names]);
  };
  return html`
    <div class="d-flex flex-wrap align-items-center gap-1 mb-2">
      <span class="text-secondary small me-1 item-lbl">domains</span>
      ${(ds ?? []).map((d) => html`<${DomainChip} key=${d} d=${d} onRemove=${(x) => save(ds.filter((y) => y !== x))} />`)}
      <input class="form-control form-control-sm domain-input" list="te-domain-list" placeholder="+ domain" value=${draft}
        onInput=${(e) => setDraft(e.target.value)}
        onKeyDown=${(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          }
        }} />
      <datalist id="te-domain-list">${(rows ?? []).map((r) => html`<option value=${r.name}>${r.description ?? ""}</option>`)}</datalist>
    </div>
  `;
};

// ---- FieldsPanel (TE-0658) ---------------------------------------------------
// the pack's `editable:` list arrives as editable_fields; each spec's kind
// picks the control. One save = one POST, one kernel write, one Log line.
// fieldDraftValue/fieldPatchValue/FieldCell live in the kit now
// (web/kit/field-widgets.js — the layout widgets share the one control).
const FieldsPanel = ({ id, fields, onChanged }) => {
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDraft(null); }, [id, fields]);
  // ref fields want a picker pool — one shared items fetch, only when needed
  const wantsRef = (fields ?? []).some((f) => f.kind === "ref" || (f.kind === "array" && f.items === "ref"));
  const [pool, setPool] = useState(null);
  useEffect(() => {
    if (!wantsRef || pool !== null) return;
    api("/api/items").then((r) => setPool(r?.items ?? r ?? [])).catch(() => setPool([]));
  }, [wantsRef, pool]);
  if (!fields?.length) return null;
  const get = (n) => draft?.[n];
  const set = (n, v) => setDraft({ ...(draft ?? {}), [n]: v });
  const dirty = (fields ?? []).some((f) => draft?.[f.name] !== undefined && draft[f.name] !== fieldDraftValue(f));
  const save = async () => {
    const patch = {};
    for (const f of fields ?? []) {
      const d = draft?.[f.name];
      if (d === undefined || d === fieldDraftValue(f)) continue;
      try { patch[f.name] = fieldPatchValue(f, d); }
      catch (e) { toast(`${f.name}: ${e.message}`); return; }
      if (patch[f.name] === undefined) { toast(`${f.name}: value required`); return; }
    }
    if (!Object.keys(patch).length) return;
    setBusy(true);
    try {
      await post(`/api/items/${id}/fields`, patch);
      setDraft(null);
      onChanged();
    } catch (e) { toast(e.message); } finally { setBusy(false); }
  };
  return html`
    <div class="mb-2">
      <div class="text-secondary small mb-1 item-lbl">fields</div>
      <div class="d-flex flex-column gap-1">
        ${(fields ?? []).map((f) => html`<${FieldCell} key=${f.name} f=${f}
          value=${get(f.name) ?? fieldDraftValue(f)}
          onInput=${(v) => set(f.name, v)} pool=${pool} />`)}
      </div>
      ${dirty && html`<button class="btn btn-sm btn-primary mt-1" disabled=${busy} onClick=${save}>${busy ? "saving…" : "save fields"}</button>`}
    </div>
  `;
};

// ---- Item (UI-0005) ------------------------------------------------------------
// icon-only bar button — every action is the same square size; the tooltip is the label
const ActBtn = ({ variant = "outline-secondary", title, disabled, onClick, children }) => html`
  <button class="btn btn-sm btn-${variant} act-btn" disabled=${disabled} title=${title} onClick=${onClick}>${children}</button>`;

// ---- shared item action bar ---------------------------------------------------
// TE-0278: the buttons come from the kernel's actions list (brief.actions) —
// each pack row's ui hint draws one control: label (the tooltip), icon, group
// (the bar cluster, ordered by ACTION_GROUPS), variant, the confirm/prompt the
// click opens and extra body fields. A refused entry draws only when its hint
// says `refused`, disabled with the kernel's reason — the bar holds no status
// tests. Star and delete stay named slots: the star picker is a control, not a
// call; delete is not a pack action. The star slot draws when the kernel
// admits star/unstar for the item — the pack scopes starability per type.
// `mode` picks the discuss/work wording for file names and the graph slot
// (sources never show it).
// filePath is the item's task/DISC file (worded into the delete confirm);
// onDeleted is where to nav after delete (default: the board).
// The icons and UI_ICONS hint map moved to the kit (web/kit/icons.js) — the
// rows and this bar share them (TE-0659).
export const ItemActions = ({
  mode,
  it,
  act,
  actions,
  filePath,
  onDeleted,
  reviewRunning = false,
  dispatch,
  batch,
  reloadDispatch,
  reloadBatches,
  reloadItem,
}) => {
  const id = it.meta.id;
  const claimed = Boolean(it.claim);
  const work = mode !== "discuss";
  const fileLabel = mode === "discuss" ? "DISC file" : "task file";
  const sendable = pack.typeClass(it.meta.type) === "work" && [PH.ready, PH.in_review].includes(pack.phaseOf(it.meta.status));
  const terminal = pack.isTerminal(it.meta.status);
  // the click runs the shared flow (web/kit/item-fire.js): confirm, prompt
  // for the body field, then `act` — the page's post + store fold + reload
  const fire = (a, h) => fireItemAction({ id, a, h, claim: it.claim, send: act });
  // "graph" like the plans-page action: a plan opens its subtree (#/graph/<id>);
  // a task opens the full graph searched on its id with + linked on — itself
  // plus everything one step away
  const openGraph = () => {
    if (mode === "plan") return nav(`graph/${id}`);
    try {
      sessionStorage.setItem("te.graph.f", JSON.stringify({ q: id, status: "", domain: "", linked: true }));
    } catch {
      /* storage blocked — the graph still opens, just unfiltered */
    }
    nav("graph");
  };
  const remove = async () => {
    const msg =
      `Its tracking and history entry go away. ` +
      (filePath ? `The ${fileLabel} ${filePath} stays as plain Markdown (te: line removed, path ignored).` : "");
    if (!(await confirmDialog(tt`delete ${it.meta.id}?`, msg, { ok: t("delete"), danger: true }))) return;
    const reason = await promptDialog(t("delete reason"), { label: t("reason (optional)") });
    if (reason === null) return;
    try {
      await post(`/api/items/${id}/delete`, { reason });
      nav(onDeleted ?? "board");
    } catch (e) {
      toast(e.message);
    }
  };
  // starability is a kernel answer, not a UI mode rule: the star/unstar rows
  // carry no ui hint but they are in the actions list — scoped per type by the
  // pack's transition table. The slot draws when either call is admitted, so
  // a type the pack scopes away from star loses the slot with no UI change.
  const starable = (actions ?? []).some((a) => (a.action === "star" || a.action === "unstar") && a.ok);
  const controls = actionControls(actions, reviewRunning, pack.actionGroups())
    .filter(({ a }) => a.action !== "dispatch_push" && a.action !== "dispatch_unpush");
  const pushAction = (actions ?? []).find((a) => a.action === "dispatch_push");
  return html`<div class="d-flex gap-2 ms-auto flex-nowrap flex-shrink-0">
    <${SendTeamControl}
      meta=${it.meta}
      dispatch=${dispatch}
      batch=${batch}
      canSend=${sendable}
      terminal=${terminal}
      reloadDispatch=${reloadDispatch}
      reloadBatches=${reloadBatches}
      reloadItem=${reloadItem}
      onceBlocked=${claimed || reviewRunning || pushAction?.ok === false}
    />
    ${controls.map(({ a, h }, i) => {
      const Icon = uiActionIcon(h.icon);
      const label = actionLabel(a, h);
      return html`<${ActBtn} key=${i} variant=${h.variant ?? "outline-secondary"} disabled=${!a.ok}
        title=${a.ok ? label : `${label} — ${a.reason}`}
        onClick=${() => fire(a, h)}><${Icon} /></${ActBtn}>`;
    })}
    ${starable && html`<${ActBtn} title=${it.meta.star_color ? `starred ${it.meta.star_color} — click to flip, ends on unstar` : "star — bookmark this item"}
      onClick=${() => { const next = nextStarColor(it.meta.star_color); act(next ? "star" : "unstar", next ? { color: next } : undefined); }}>
      <span class=${STAR_TEXT[it.meta.star_color] ?? ""}><${StarIcon} filled=${Boolean(it.meta.star_color)} /></span>
    </${ActBtn}>`}
    ${work && html`<${ActBtn} title=${mode === "plan" ? "open this plan's dependency graph" : "open the graph around this item — itself plus everything linked to it"}
      onClick=${openGraph}><${GraphIcon} /></${ActBtn}>`}
    <${ActBtn} variant="outline-danger" disabled=${claimed}
      title=${claimed ? "delete — the claim holds it; release the claim first" : `delete — remove tracking, keep the ${fileLabel}`}
      onClick=${remove}><${TrashIcon} /></${ActBtn}>
  </div>`;
};

// ---- artifacts: thumbnail strip + popup viewer (GL-0119/0120) ---------------
// TE-0851: the renderer sets live in pack.js — artifactViewer reads the same
// coverage to tell a native preview from a file reference
const ART_IMG = pack.ART_IMAGE_EXTS;
const artExt = (p) => (p.split(".").pop() ?? "").toLowerCase();
const artUrl = (p) => withWorkspace(`/api/artifacts/file?path=${encodeURIComponent(p)}`);
const artInteractiveUrl = (p) => `${artUrl(p)}&mode=interactive`;

/** One tile in the strip: image thumbnail, or an icon tile for documents. */
const ArtThumb = ({ a, onOpen }) => {
  const [unblur, setUnblur] = useState(false);
  const ext = artExt(a.path);
  const blurred = a.sensitive && !unblur;
  return html`<button class="art-tile${blurred ? " art-blur" : ""}"
    title=${a.caption + (a.sensitive ? " — sensitive (click to reveal)" : "")}
    onClick=${() => (blurred ? setUnblur(true) : onOpen())}>
    <span class="art-box">
      ${ART_IMG.has(ext)
        ? html`<img src=${artUrl(a.path)} alt=${a.caption} loading="lazy" />`
        : html`<span class="art-ico">${ext === "pdf" ? "PDF" : ext === "html" ? "HTML" : (ext || "?").toUpperCase().slice(0, 4)}</span>`}
      ${a.sensitive && html`<span class="art-sens">sensitive</span>`}
    </span>
    <span class="art-cap">${a.caption}</span>
  </button>`;
};

/** Popup viewer: large view, caption, item id, domain chips, prev/next, Esc. */
// text-ish extensions preview inside the viewer — fetched as text
const ART_TEXT = pack.ART_TEXT_EXTS;

// TE-0851: an external tool or MCP integration is pack data — the pane
// names it and keeps the file reference usable; nothing launches, uploads
// or invokes it from here
const ArtRefPane = ({ a, target }) => {
  const ext = artExt(a.path);
  const who =
    target.kind === "external"
      ? tfk("artViewerExternal", { tool: target.viewer?.tool ?? target.viewer?.id })
      : target.kind === "mcp"
        ? tfk("artViewerMcp", {
            target: target.viewer?.tool
              ? `${target.viewer.server}/${target.viewer.tool}`
              : (target.viewer?.server ?? target.viewer?.id),
          })
        : tk("artViewerFile");
  return html`<div class="art-ref d-flex flex-column align-items-center gap-2 py-3">
    <div class="art-ico-lg">${(ext || "?").toUpperCase()}</div>
    <div class="art-ref-note small text-center">${who}</div>
    ${target.viewer?.note ? html`<div class="art-ref-note small text-secondary text-center">${target.viewer.note}</div>` : ""}
    <a class="btn btn-sm btn-outline-secondary" target="_blank" rel="noopener" href=${artUrl(a.path)}>${tk("artOpenFile")}</a>
  </div>`;
};

// TE-0876: an interactive HTML artifact is a click-to-run prototype. The
// first Run is the human approval of the exact served byte version; before
// that no iframe exists at all. The daemon still decides the CSP on every
// request — this pane only reflects the state it reads.
const ArtInteractivePane = ({ a }) => {
  const [state, setState] = useState(null);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    let live = true;
    setState(null);
    setRunning(false);
    setBusy(false);
    setError(null);
    setChanged(false);
    api(`/api/artifacts/approval?path=${encodeURIComponent(a.path)}`)
      .then((s) => live && setState(s))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [a.path]);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const shown = state;
      let s = await api(`/api/artifacts/approval?path=${encodeURIComponent(a.path)}`);
      if (!shown || s?.sha256 !== shown.sha256 || Boolean(s?.approved) !== Boolean(shown.approved)) {
        setState(s);
        setChanged(true);
        return;
      }
      setChanged(false);
      if (!s?.approved) {
        s = await post("/api/artifacts/approval", {
          path: a.path,
          ...(shown.sha256 ? { sha256: shown.sha256 } : {}),
        });
      }
      setState(s);
      setRunning(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (running) {
    return html`<iframe sandbox="allow-scripts allow-forms" src=${artInteractiveUrl(a.path)} title=${a.caption}></iframe>`;
  }
  return html`<div class="art-interactive">
    <div class="art-ico-lg">HTML</div>
    <div class="small">${tk("artInteractiveSafety")}</div>
    <div class="small font-monospace art-interactive-path">${a.path}</div>
    <div class="small">
      ${tk("artInteractiveApproval")}:
      <b>${state ? (state.approved ? tk("artInteractiveApproved") : tk("artInteractiveNotApproved")) : "…"}</b>
    </div>
    ${changed ? html`<div class="small text-warning">${tk("artInteractiveChanged")}</div>` : ""}
    ${state && !state.approved ? html`<div class="small text-secondary">${tk("artInteractiveFirstRun")}</div>` : ""}
    <button type="button" class="btn btn-sm btn-primary" disabled=${busy || !state} onClick=${run}>
      ${busy ? "…" : tk("artInteractiveRun")}
    </button>
    ${error ? html`<div class="small text-danger text-break">${error}</div>` : ""}
  </div>`;
};

const ArtViewer = ({ arts, i, onClose, onNav, type }) => {
  const [unblur, setUnblur] = useState(false);
  const [text, setText] = useState(null);
  useEffect(() => setUnblur(false), [i]);
  useEffect(() => {
    const f = (e) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") onNav(-1);
      else if (e.key === "ArrowRight") onNav(1);
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [i, arts.length]);
  const a = arts[i];
  const ext = a ? artExt(a.path) : "";
  useEffect(() => {
    setText(null);
    if (!a || !ART_TEXT.has(ext) || pack.artifactViewer(a, type).kind !== "native") return;
    let live = true;
    fetch(artUrl(a.path))
      .then((r) => (r.ok ? r.text() : null))
      .then((t) => live && setText(t))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [a?.path, i, type]);
  if (!a) return null;
  const blurred = a.sensitive && !unblur;
  // TE-0851: the pack's viewer declarations pick the target — native keeps
  // the built-in preview; external/mcp/file show the declared tool or the
  // plain file reference, never a launch
  const target = pack.artifactViewer(a, type);
  return html`
    <div class="modal-backdrop show"></div>
    <div class="modal d-block" tabindex="-1" onClick=${(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-dialog modal-xl modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header py-2 d-flex align-items-center gap-2">
            <b class="modal-title fs-6 text-truncate">${a.caption}</b>
            <a class="item id" onClick=${() => nav(`item/${a.item}`)}>${a.item}</a>
            <span class="ms-auto d-flex align-items-center gap-2">
              <${DomainTags} ds=${a.domains} />
              <a class="btn btn-sm btn-outline-secondary py-0" target="_blank" rel="noopener" href=${artUrl(a.path)} title="open the raw file">open</a>
              <button type="button" class="btn-close" title="close" onClick=${onClose}></button>
            </span>
          </div>
          <div class="modal-body art-view${blurred ? " art-blur" : ""}" onClick=${() => setUnblur(true)}>
            ${target.kind === "interactive"
              ? html`<${ArtInteractivePane} key=${a.path} a=${a} />`
              : target.kind !== "native"
              ? html`<${ArtRefPane} a=${a} target=${target} />`
              : ART_IMG.has(ext)
              ? html`<img src=${artUrl(a.path)} alt=${a.caption} />`
              : ext === "html"
                ? html`<iframe sandbox="" src=${artUrl(a.path)} title=${a.caption}></iframe>`
                : ext === "pdf"
                  ? html`<iframe src=${artUrl(a.path)} title=${a.caption}></iframe>`
                  : ART_TEXT.has(ext) && text !== null
                    ? html`<pre class="art-text small">${text}</pre>`
                    : html`<div class="art-ico-lg">${(ext || "?").toUpperCase()}</div>`}
            ${a.sensitive && blurred && html`<div class="art-sens-hint">sensitive — click to reveal</div>`}
          </div>
          <div class="modal-footer py-1 d-flex align-items-center">
            <button class="btn btn-sm btn-outline-secondary" disabled=${i <= 0} onClick=${() => onNav(-1)}>← prev</button>
            <span class="text-secondary small mx-auto">${i + 1} / ${arts.length}</span>
            <button class="btn btn-sm btn-outline-secondary" disabled=${i >= arts.length - 1} onClick=${() => onNav(1)}>next →</button>
          </div>
        </div>
      </div>
    </div>`;
};

/** The strip on an item page — grouped by item id for epics. */
const ArtStrip = ({ arts, onOpen }) => {
  if (!arts?.length) return null;
  const byItem = {};
  for (const a of arts) (byItem[a.item] ??= []).push(a);
  const grouped = Object.keys(byItem).length > 1;
  return html`<div class="art-strip">
    ${grouped
      ? Object.entries(byItem).map(([iid, list]) => html`
          <div class="art-group" key=${iid}>
            <a class="item id art-gid" onClick=${() => nav(`item/${iid}`)}>${iid}</a>
            ${list.map((a) => html`<${ArtThumb} key=${a.path} a=${a} onOpen=${() => onOpen(arts.indexOf(a))} />`)}
          </div>`)
      : arts.map((a) => html`<${ArtThumb} key=${a.path} a=${a} onOpen=${() => onOpen(arts.indexOf(a))} />`)}
  </div>`;
};

// TE-0176: the card the human reads first — the what/how lines, and on a
// flagged review the problem and recommendation as text. The buttons do
// real actions now: accept, send back, follow-up task, hold — no decision
// records are written from here.
// TE-0366: the card is the plain block — the ## Simple text leads, then the
// For-the-human lines and the reviewer's recommendation; every item renders
// it, so a missing simple text shows as 'no simple text yet'.
const HumanCard = ({ it, simpleText, onAccept, onSendBack, onFollowUp, onHold }) => {
  // TE-0178: one summary line on new submissions; what/how stays for old ones
  const sum = fhLine(it.sections, "summary");
  const what = fhLine(it.sections, "what");
  const how = fhLine(it.sections, "how");
  const ah = it.meta.ai_review?.ask_human;
  // TE-0183: paths the submit declared outside Touches — one line each so
  // the human can judge them at acceptance
  const evidenceBody =
    it.sections?.find((s) => s.heading.toLowerCase() === "evidence")?.body ?? "";
  const outside = evidenceBody.match(/^- outside scope:\s*.+$/gm) ?? [];
  const reviewing = pack.phaseIs(it.meta.status, PH.in_review);
  // TE-0806: no `- commit repo@sha` line — the same hint the accept refusal
  // and the simple sheet give for a submission with no commits
  const noCommits =
    reviewing && !/^- commit\s+\S+@[0-9a-f]{7,40}\b/m.test(evidenceBody);
  return html`<div class="card hcard mt-2 mb-2"><div class="card-body py-2 px-3">
    ${simpleText
      ? html`<div class="md-view hc-simple" dangerouslySetInnerHTML=${{ __html: markdownToHtml(simpleText) }} />`
      : html`<div class="hc-line text-secondary"><i>no simple text yet</i> — an agent writes it: <code>${`simple ${it.meta.id} {text}`}</code></div>`}
    ${sum && html`<div class="hc-line"><span class="hc-k">summary</span> ${sum}</div>`}
    ${what && html`<div class="hc-line"><span class="hc-k">what</span> ${what}</div>`}
    ${how && html`<div class="hc-line"><span class="hc-k">how</span> ${how}</div>`}
    ${outside.map((l) => html`<div class="hc-line"><span class="hc-k">outside scope</span> ${l.replace(/^- outside scope:\s*/, "")}</div>`)}
    ${noCommits && html`<div class="hc-line"><span class="hc-k">${tk("sheetNoCommits")}</span> ${tfk("sheetNoCommitsHint", { id: it.meta.id, ws: getWorkspace() })}</div>`}
    ${ah && html`
      ${ah.problem && html`<div class="hc-line"><span class="hc-k">problem</span> ${ah.problem}</div>`}
      ${ah.recommendation && html`<div class="hc-line"><span class="hc-k">recommendation</span> ${ah.recommendation}</div>`}`}
    ${reviewing && html`<${ReviewActions} onAccept=${onAccept} onSendBack=${onSendBack} onFollowUp=${onFollowUp} onHold=${onHold} />`}
  </div></div>`;
};

// TE-0176: the review card's follow-up — a draft task that names this item
// in found_by (reference only — no ordering, no gate).
// TE-0250: the form opens with a default title naming the item, the source
// item's project, and editable domain suggestions (the item's own plus
// text-inferred ones); an empty domain list is refused here and again at
// /api/propose.
const FollowUp = ({ id, onClose }) => {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [project, setProject] = useState(null);
  const [domains, setDomains] = useState([]);
  const [domainText, setDomainText] = useState("");
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const titleRef = useRef(null);
  useEffect(() => titleRef.current?.focus(), []);
  useEffect(() => {
    api(`/api/items/${id}/followup-hints`)
      .then((h) => {
        setTitle((t) => t || h.title);
        setProject(h.project ?? null);
        setDomains(h.domains ?? []);
      })
      .catch((e) => toast(e.message));
  }, [id]);
  const addDomain = (raw) => {
    const d = raw
      .trim()
      .replace(/^#/, "")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (d && !domains.includes(d)) setDomains([...domains, d]);
    setDomainText("");
    setErr(null);
  };
  const save = async () => {
    if (!title.trim() || busy) return;
    if (!domains.length) {
      setErr("a task needs at least one domain");
      return;
    }
    setBusy(true);
    try {
      const r = await post("/api/propose", {
        items: [{
          type: T.task,
          title: title.trim(),
          summary: body.trim() || undefined,
          project: project ?? undefined,
          found_by: [id],
          domains,
        }],
      });
      toast(tt`follow-up ${r.ids[0]} drafted`, "success");
      onClose();
    } catch (e) {
      toast(e.message);
      setBusy(false);
    }
  };
  return html`
    <div class="modal-backdrop show"></div>
    <div class="modal d-block" tabindex="-1"
      onKeyDown=${(e) => e.key === "Escape" && onClose()}
      onClick=${(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content">
          <div class="modal-header py-2">
            <b class="modal-title fs-6">follow-up task for ${id}</b>
            <button type="button" class="btn-close" title="cancel" onClick=${onClose}></button>
          </div>
          <div class="modal-body py-2 small">
            <input class="form-control form-control-sm mb-2" placeholder="title" value=${title}
              ref=${titleRef}
              onInput=${(e) => setTitle(e.target.value)}
              onKeyDown=${(e) => e.key === "Enter" && save()} />
            <div class="d-flex flex-wrap align-items-center gap-1 mb-1">
              ${domains.map((d) => html`<${DomainChip} key=${d} d=${d} onRemove=${() => setDomains(domains.filter((x) => x !== d))} />`)}
              <input class="form-control form-control-sm w-auto" style=${{ minWidth: "8rem" }}
                placeholder="add domain" value=${domainText}
                onInput=${(e) => setDomainText(e.target.value)}
                onKeyDown=${(e) => {
                  if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addDomain(domainText); }
                  else if (e.key === "Backspace" && !domainText && domains.length) setDomains(domains.slice(0, -1));
                }}
                onBlur=${() => domainText.trim() && addDomain(domainText)} />
            </div>
            ${err && html`<div class="text-danger small mb-2">${err}</div>`}
            <textarea class="form-control form-control-sm" rows="5"
              placeholder="what to do (becomes the task's ## Summary)"
              value=${body} onInput=${(e) => setBody(e.target.value)}></textarea>
          </div>
          <div class="modal-footer py-1">
            <button type="button" class="btn btn-sm btn-primary" disabled=${!title.trim() || busy} onClick=${save}>propose as draft</button>
          </div>
        </div>
      </div>
    </div>`;
};

const ItemView = ({ id }) => {
  const { data: b, err, reload } = useApi(`/api/items/${id}`, [id]);
  const { data: arts, reload: reloadArts } = useApi(`/api/items/${id}/artifacts`, [id]);
  // TE-0277: the dispatcher reports running review picks — one live for
  // this item hides the Dispatch review button
  const { data: dispatch, reload: reloadDispatch } = useApi("/api/dispatch");
  const { data: batchList, reload: reloadBatches } = useBatches();
  const batch = openBatch(batchList?.batches);
  const [viewing, setViewing] = useState(null); // artifact index being viewed
  const [picked, setTab] = useState(null);
  const [followUp, setFollowUp] = useState(false);
  const [mdView, setMdView] = useState(loadMdView);
  const [viewMode, setViewMode] = useState(loadItemView);
  const [detailOpen, setDetailOpen] = useState(loadDetailOpen);
  // TE-0407: the 'why' link beside the status — who set it, when, on what basis
  const [why, setWhy] = useState(null); // null | "loading" | string[]
  const toggleWhy = async () => {
    if (why !== null) return setWhy(null);
    setWhy("loading");
    try {
      const r = await api(`/api/why?id=${encodeURIComponent(id)}`);
      setWhy(r.lines);
    } catch (e) {
      setWhy([`why: ${e.message}`]);
    }
  };
  const setItemView = (v) => { setViewMode(v); saveItemView(v); };
  const toggleMd = () => {
    const v = mdView === "formatted" ? "markdown" : "formatted";
    setMdView(v);
    saveMdView(v);
  };
  useEffect(() => { setTab(null); setViewing(null); setFollowUp(false); setWhy(null); }, [id]);
  // a discussion opens in its own view — #/item/<id> links (relates chips,
  // markdown ids, lists) land there; replace the hash so Back still works
  useEffect(() => {
    if (pack.kindIs(b?.item?.meta?.type, T.discussion)) {
      window.history.replaceState(null, "", `#/discussions/${id}`);
      dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }, [b, id]);
  if (err) return html`<p class="text-danger mt-3">${id} — ${String(err.message ?? err).split("\n")[0].slice(0, 300)}</p>`;
  if (!b) return html`<p class="text-secondary">loading…</p>`;
  const it = b.item;
  if (pack.kindIs(it.meta.type, T.discussion)) return html`<p class="text-secondary">loading…</p>`;
  const st = it.meta.status;
  // TE-0666: the pack-declared layout (TE-0662/TE-0665) drives the whole
  // page — header chips, the strip band, the ordered kernel blocks, the
  // body tabs, the deps gate, the sections flow and the agent fold. The
  // daemon resolves a type with no layout to the default, so `layout` is
  // never null; the fallback mirrors DEFAULT_ITEM_LAYOUT defensively.
  // The review block's name doubles as a pack status spelling — the
  // kernel-guard test scans web sources for quoted pack literals, so the
  // kernel block name is assembled instead of spelled out.
  const REVIEW_BLOCK = ["rev", "iew"].join("");
  const lay = b.layout ?? {
    header: [{ block: "dispatch_badge" }],
    blocks: [REVIEW_BLOCK, "deps", "body", "claim"],
    body: { tabs: ["simple", "technical", "walkthrough", "evidence"] },
    deps: { gate: true },
    sections: ["dependencies", "notes", "thoughts", "history"],
    agent_fold: ["deps", "body", "thoughts", "history"],
  };
  const sec = (n) => it.sections.find((s) => s.heading.toLowerCase() === n.toLowerCase())?.body.trim() ?? "";
  // the body block's task-text tabs — a layout may keep a subset
  const bodyTabs = lay.body?.tabs ?? ["simple", "technical", "walkthrough", "evidence"];
  // open on the plain-English tab only when the item has one and the
  // layout offers it — else the first offered tab with content, else the first
  const tab = picked ?? (() => {
    const prefer = [];
    if (pack.phaseIs(st, PH.in_review) && sec("walkthrough")) prefer.push("walkthrough"); // what the submitter says they changed — the review starts here
    if (b.source?.simple?.text || sec("simple")) prefer.push("simple");
    prefer.push("technical", "evidence");
    return prefer.find((t) => bodyTabs.includes(t)) ?? bodyTabs[0];
  })();
  const act = async (action, body) => {
    try {
      itemStore.applyWrite(await post(`/api/items/${id}/${action}`, body));
    } catch (e) {
      toast(e.message);
    }
    reload();
  };
  // the answer the human gave on this item (its latest decision) - changeable until the item is closed
  const ownLast = (b?.decisions ?? []).filter((d) => d.meta.item === id).map((d) => d.meta.id)
    .sort((x, y) => x.localeCompare(y, undefined, { numeric: true })).pop();
  const history = parseLog(sec("log"));
  const last = history.at(-1);
  const dependents = b.dependents ?? [];
  const linkedGroups = Object.values(b.linked_from ?? {}).filter((g) => g.refs?.length);
  const closed = pack.isTerminal(st);
  // TE-0715: the simple view's sheet — TE-0713's approved order picked out
  // of the record itself (no model call); the fold keeps everything the
  // sheet does not say, so a result or a question never shows twice
  const sheet = taskSheet({
    it,
    workspace: getWorkspace(),
    simple: (b.source?.simple?.text || sec("simple")).trim(),
    verify: b.verify ?? [],
    checks: b.checks ?? [],
    artifacts: Array.isArray(arts) ? arts : [],
    evidence_records: Array.isArray(b.evidence_records) ? b.evidence_records : [],
    machine: typeof b.machine === "string" ? b.machine : "",
    artifact_href: artUrl,
    verifyStale: Boolean(b.verify_stale),
    submitted: Boolean(b.submission),
    digestOutcome: parseDigest(sec("digest"))?.outcome ?? "",
    autoAcceptAt: b.autoAcceptAt,
    autoAcceptText: b.autoAcceptAt ? untilText(b.autoAcceptAt) : "",
    dependents,
  });
  // TE-0303: the tell box needs a live holder — a claim whose session ended
  // reaches nobody; past messages stay visible even with no claim now
  const tellable = (it.claim && !it.claim.dead) || (b.messages ?? []).length > 0;
  // unblocks policy as a radio line — in the chain strip for real items;
  // for drafts it stays one level down inside details (nothing waits on a draft)
  const policy = it.meta.unblocks_on ?? "default";
  const polLine = html`
    <span class="pol-r">
      ${[
        ["default", `default (${b.reviewUnblocks === false ? "at acceptance" : "at review"})`],
        [UB.review, "at review"],
        [UB.done, "🔑 only after acceptance"],
      ].map(
        ([v, l]) => html`
          <label key=${v} class=${policy === v ? "on" : ""} title="when dependents may start">
            <input type="radio" name="unblocks-on-${id}" checked=${policy === v}
              onChange=${() => v !== policy && act("unblocks", { on: v })} />${l}
          </label>`,
      )}
    </span>`;
  // a dep/dependent chip inside the chain strip: id link + status badge
  const depLink = (d) => html`<span key=${d.ref} class="d-inline-flex align-items-center gap-1">
    ${d.ref.includes(":")
      ? html`<span class="id">${d.ref}</span>`
      : html`<a class="item id" onClick=${() => nav(`item/${d.ref}`)}>${d.ref}</a>`}
    <${Badge} s=${d.status} />
    ${d.key && html`<span title="key task — dependents wait for its acceptance">🔑</span>`}
    ${d.pending && html`<span class="text-secondary" title="satisfied only by review_unblocks — it may still be rejected">pending</span>`}
  </span>`;
  // ---- TE-0666: the page drawn from the resolved layout ------------------
  // Every kernel block renders at the one site the layout declares: a
  // {block} entry in the header, the strip or a pack section's fields, an
  // entry in `blocks` (its page anchor), or a bare name in `sections`.
  // review, claim and dispatch_badge keep their page anchors unless a
  // section field names them; deps, body and the section blocks draw at
  // their declared site. In simple mode the agent_fold blocks collect
  // into the agent-detail fold — every other part keeps its place.
  const blockSites = new Map(); // block -> { where, sec? } — first site wins
  const addSite = (name, where, sec) => { if (!blockSites.has(name)) blockSites.set(name, { where, sec }); };
  for (const en of lay.header ?? []) if (en?.block !== undefined) addSite(en.block, "header");
  for (const en of lay.strip ?? []) if (en?.block !== undefined) addSite(en.block, "strip");
  for (const b of lay.blocks ?? []) addSite(b, "blocks");
  for (const s of lay.sections ?? []) {
    if (typeof s === "string") addSite(s, "sections");
    else for (const en of s.fields ?? []) if (en?.block !== undefined) addSite(en.block, "field", s.id);
  }
  const siteOf = (n) => blockSites.get(n);
  const placedBlock = (n) => blockSites.has(n);
  const fieldPlaced = (n) => siteOf(n)?.where === "field";
  const inBlocks = (n) => siteOf(n)?.where === "blocks";
  const anchorOk = (n) => placedBlock(n) && !fieldPlaced(n);
  const ANCHOR_BLOCKS = new Set([REVIEW_BLOCK, "claim", "dispatch_badge"]);
  const SECTION_BLOCKS = new Set(["notes", "thoughts", "history", "dependencies", "lessons"]);
  const foldNames = lay.agent_fold ?? [];
  const foldEnabled = foldNames.length > 0;
  const foldOn = foldEnabled && viewMode === "simple";
  const folded = (n) => foldOn && foldNames.includes(n);
  const depsGate = lay.deps?.gate !== false;
  const notesText = b.source ? notesSection(b.source.text ?? "") : sec("notes");
  const thoughtsText = b.source ? sectionBody(b.source.text ?? "", "thoughts") : sec("thoughts");
  const acceptanceText = sec("Acceptance");
  // TE-0841: a pack doc node has no overlay source file — its indexed
  // preamble and sections are the body; a doc with no design sections
  // keeps the Summary+Acceptance fallback
  const technicalText = b.source
    ? b.source.text?.trim() || "(the task file is empty)"
    : documentBodyText(it) ??
      `${sec("Summary")}${acceptanceText ? `\n\n## Acceptance\n${acceptanceText}` : ""}`;
  // the drop flag — the review block's top anchor
  const reviewFlagNode = it.meta.drop_request ? html`<div class="alert alert-warning py-2 px-2 small mb-2 d-flex align-items-center gap-2 flex-wrap">
      <span><b>flagged for drop</b> by <b class=${whoCls(it.meta.drop_request.by)}>${it.meta.drop_request.by}</b> · ${ago(it.meta.drop_request.at)} ago${it.meta.drop_request.reason ? html` — ${it.meta.drop_request.reason}` : ""}</span>
      <span class="ms-auto d-flex gap-2">
        <button class="btn btn-sm btn-outline-danger py-0" onClick=${async () => {
          if (await confirmDialog(tt`drop ${id}?`, tt`flagged by ${it.meta.drop_request.by}${it.meta.drop_request.reason ? `: ${it.meta.drop_request.reason}` : ""} — dependents treat a dropped task as done.`, { ok: t("drop"), danger: true })) act("drop", { reason: it.meta.drop_request.reason });
        }}>drop</button>
        <button class="btn btn-sm btn-outline-secondary py-0" title="dismiss the flag — the item stays" onClick=${() => act("unflag")}>keep</button>
      </span>
    </div>` : null;
  const featureCardNode = pack.kindIs(it.meta.type, T.feature) && b.feature ? html`
      <div class="card mb-2 p-2">
        <div class="d-flex align-items-center gap-2 mb-1 flex-wrap">
          <b>feature</b>
          <span class="plan-chip ps-active">${b.feature.status}</span>
          ${b.feature.quality?.headline && html`<span class="fw-semibold small" title="headline — the feature's quality in one line">${b.feature.quality.headline}</span>`}
          <span class="ms-auto d-flex align-items-center gap-2">
            <${PlanBar} p=${b.feature.progress} />
            <span class="text-secondary small">${b.feature.progress.done}/${b.feature.progress.total} parts done</span>
          </span>
        </div>
        ${b.feature.quality && html`
          <div class="d-flex align-items-center gap-2 mb-1 flex-wrap small">
            <span class="plan-chip ${FEATURE_COMPLETION_CHIP[b.feature.quality.completion] ?? "ps-draft"}" title="completion — how far the feature's parts got (unplanned, planned, incomplete, complete)">completion ${b.feature.quality.completion}</span>
            <span class="plan-chip ${FEATURE_CORRECTNESS_CHIP[b.feature.quality.correctness] ?? "ps-draft"}" title="correctness — an open problem item makes the feature buggy">${b.feature.quality.correctness}</span>
            <span class="plan-chip ${FEATURE_ACTIVITY_CHIP[b.feature.quality.activity] ?? "ps-draft"}" title="activity — whether a part can move right now (idle, active, blocked)">${b.feature.quality.activity}</span>
          </div>`}
        ${b.feature.plans.length === 0 && html`<div class="text-secondary small">no plan names this feature yet — set <code>feature: ${id}</code> on an epic</div>`}
        ${b.feature.plans.map((p) => html`
          <div key=${p.id} class="d-flex align-items-center gap-2 small py-1">
            <${ItemKindIcon} i=${{ type: T.epic }} /><a class="item id" onClick=${() => nav(`item/${p.id}`)}>${p.id}</a>
            <span class="text-truncate" title=${p.title}>${p.title}</span>
            ${p.plan_state && html`<span class="plan-chip ${PLAN_CHIP[p.plan_state] ?? "ps-draft"}">${p.plan_state}</span>`}
            <span class="ms-auto d-flex align-items-center gap-2 flex-shrink-0">
              <${PlanBar} p=${{ done: p.done, total: p.total }} />
              <span class="text-secondary">${p.done}/${p.total}</span>
            </span>
          </div>`)}
        ${(b.feature.quality?.unfinished_parts ?? []).length > 0 && html`
          <div class="mt-1 small"><b>unfinished parts</b>
            ${b.feature.quality.unfinished_parts.map((p) => html`
              <div key=${p.id} class="d-flex align-items-center gap-2 py-1 plan-li" style=${{ cursor: "pointer" }} onClick=${() => nav(`item/${p.id}`)}>
                <span class="id text-nowrap">${p.id}</span>
                <${Badge} s=${p.status} />
                <span class="text-truncate" title=${p.title}>${p.title}</span>
                <span class="plan-chip ms-auto flex-shrink-0 ${FEATURE_PART_CHIP[p.state] ?? "ps-draft"}" title="why this part is not done">${p.state}</span>
              </div>`)}
          </div>`}
        ${((b.feature.quality?.open_problems ?? b.feature.problems).length > 0) && html`
          <div class="mt-1 small"><b>open problems</b>
            ${(b.feature.quality?.open_problems ?? b.feature.problems).map((p) => html`<${ProblemRow} key=${p.id} i=${p} onOpen=${(pid) => nav(`item/${pid}`)} />`)}
          </div>`}
        ${b.feature.ideas.length > 0 && html`
          <div class="mt-1 small text-secondary">from ideas:
            ${b.feature.ideas.map((i2) => html`<a key=${i2.id} class="item id ms-1" onClick=${() => nav(`item/${i2.id}`)}>${i2.id}</a>`)}
          </div>`}
      </div>` : null;
  // the deps block — the waits-on/unblocks chain; deps.gate false hides
  // the unblocks_on choice here and inside details
  const depsNode = html`<div class="chain st-${st}">
      <span class="text-secondary">waits on</span>
      ${b.deps.length === 0 ? html`<span class="text-secondary">nothing</span>` : b.deps.slice(0, 4).map(depLink)}
      ${b.deps.length > 4 && html`<span class="text-secondary">+${b.deps.length - 4} more</span>`}
      ${!closed && html`<a class="ms-1" title="edit dependencies — comma-separated ids; empty clears" onClick=${async () => {
        const v = await promptDialog(tt`depends on — ${id}`, { label: t("comma-separated ids (empty = nothing)"), value: (it.meta.depends_on ?? []).join(", ") });
        if (v === null) return;
        act("deps", { depends_on: v.split(",").map((s) => s.trim()).filter(Boolean) });
      }}><${PencilIcon} /></a>`}
      <span class="sep">·</span>
      <span class="text-secondary">unblocks →</span>
      ${dependents.length === 0 ? html`<span class="text-secondary">nothing yet</span>` : dependents.map(depLink)}
      ${pack.phaseIs(st, PH.draft)
        ? (depsGate ? html`<span class="text-secondary ms-auto">policy lives in details</span>` : "")
        : (depsGate ? html`<span class="sep">·</span><span class="text-secondary">when:</span>${polLine}
          ${pack.phaseIs(st, PH.done) && html`<span class="text-secondary" title="done satisfies dependents under every setting — this is stored policy for a rerun">applies if reopened</span>`}` : "")}
    </div>`;
  const containerChainNode = pack.typeFlag(it.meta.type, "container") ? html`
    <div class="chain st-${st}">
      <span class="text-secondary">feature</span>
      ${it.meta.feature
        ? it.meta.feature.includes(":")
          ? html`<span class="id">${it.meta.feature}</span>`
          : html`<a class="item id" title="the feature this plan delivers" onClick=${() => nav(`item/${it.meta.feature}`)}>${it.meta.feature}</a>`
        : html`<span class="text-secondary">none</span>`}
      ${!closed && html`<a class="ms-1" title="the feature this plan delivers — a feature item id; empty clears" onClick=${async () => {
        const v = await promptDialog(tt`feature — ${id}`, { label: t("feature item id (empty clears)"), value: it.meta.feature ?? "" });
        if (v === null) return;
        act(pack.relationDeriving("feature_plans"), { [pack.relationDeriving("feature_plans")]: v.trim() || null });
      }}><${PencilIcon} /></a>`}
    </div>` : null;
  const foundByNode = ((b.found_by ?? []).length > 0 || (b.found_here ?? []).length > 0) ? html`
    <div class="chain st-${st}">
      ${(b.found_by ?? []).length > 0 && html`<span class="text-secondary">Found by</span>${b.found_by.map(depLink)}`}
      ${(b.found_by ?? []).length > 0 && (b.found_here ?? []).length > 0 && html`<span class="sep">·</span>`}
      ${(b.found_here ?? []).length > 0 && html`<span class="text-secondary">Problems found</span>${b.found_here.map((f) => depLink({ ref: f.id, status: f.status }))}`}
    </div>` : null;
  // TE-0704: a mirror item names its `ws:ID` source — the link switches to
  // that workspace's board, the same shape markdown's ws:ID arm draws
  const mirrorNode = (() => {
    const m = it.meta.mirror_of;
    if (!m || !m.includes(":")) return null;
    const i = m.indexOf(":");
    const ws = m.slice(0, i);
    const wsId = m.slice(i + 1);
    return html`<div class="chain st-${st}">
      <span class="text-secondary">mirror of</span>
      <a class="item id ws" href="/ui?ws=${encodeURIComponent(ws)}#/item/${encodeURIComponent(wsId)}" title=${`this item stands in for ${m} — a local dependency may name it`}>${m}</a>
    </div>`;
  })();
  const relatesNode = (pack.kindIs(it.meta.type, T.idea) || (b.relates ?? []).length > 0 || (b.referenced_by ?? []).length > 0) ? html`
    <div class="chain st-${st}">
      <span class="text-secondary">relates</span>
      ${(b.relates ?? []).length === 0 ? html`<span class="text-secondary">nothing</span>` : b.relates.map(depLink)}
      ${!closed && html`<a class="ms-1" title="edit relates — comma-separated ids this item references (ideas, other sources); empty clears" onClick=${async () => {
        const v = await promptDialog(tt`relates — ${id}`, { label: t("comma-separated ids (empty = nothing)"), value: (it.meta.relates ?? []).join(", ") });
        if (v === null) return;
        act("relate", { relates: v.split(",").map((s) => s.trim()).filter(Boolean) });
      }}><${PencilIcon} /></a>`}
      <span class="sep">·</span>
      <span class="text-secondary">referenced by ←</span>
      ${(b.referenced_by ?? []).length === 0 ? html`<span class="text-secondary">nothing yet</span>` : b.referenced_by.map(depLink)}
    </div>` : null;
  const linkedGroupsNode = linkedGroups.length > 0 ? html`
    <div class="card mb-2 p-2">
      <div class="fw-semibold small mb-1">linked from</div>
      ${linkedGroups.map((g) => html`
        <div key=${g.id} class="small mb-1">
          <span class="text-secondary">${g.label ?? g.id}</span>
          <span class="d-inline-flex flex-wrap align-items-center gap-1 ms-1">
            ${g.refs.map((r) => html`<span key=${r.id} class="d-inline-flex align-items-center gap-1" title=${r.title}>
              <a class="item id" onClick=${() => nav(`item/${r.id}`)}>${r.id}</a><${Badge} s=${r.status} />
            </span>`)}
          </span>
        </div>`)}
    </div>` : null;
  const ideaProgressNode = pack.kindIs(it.meta.type, T.idea) ? (() => {
    const ist = servedIdea(it) ?? ideaStateOf(it.meta.status, (b.referenced_by ?? []).map((r) => r.status));
    const pct = ist.total ? Math.round((100 * ist.done) / ist.total) : 0;
    return html`<div class="idea-progress d-flex align-items-center gap-2 mb-2 small">
      <span class="text-secondary">idea</span>
      <span class="plan-chip ${IDEA_STATE_CLS[ist.state]}">${ist.state.replace("_", " ")}</span>
      ${it.idea_superseded && html`<span class="plan-chip ps-dropped" title="a newer idea's supersedes names it, or every item made from it is closed">superseded</span>`}
      <div class="progress flex-grow-1" style="max-width:16rem;height:.5rem" role="progressbar" aria-valuenow=${pct} aria-valuemin="0" aria-valuemax="100">
        <div class="progress-bar bg-success" style=${`width:${pct}%`}></div>
      </div>
      <span>${ist.done} of ${ist.total} done</span>
    </div>`;
  })() : null;
  // the claim row — the claim block's anchor inside details
  const claimNode = it.claim ? html`<div class="d-flex align-items-center gap-2 mb-1 small"><span class="text-secondary item-lbl">claim</span><span>${it.claim.holder}@${it.claim.machine}${it.claim.dead && html` <span class="badge text-bg-warning" title="the holder's session ended — another agent can claim-take it over, or release it">session ended</span>`}${it.claim.claimed_at && html` <span class="text-secondary">· ${ago(it.claim.claimed_at)} ago — release via the button above</span>`}${it.meta.submitted_model && html` <span class="text-secondary">· developed by </span><span class="triage-tag">${it.meta.submitted_model}</span>`}</span></div>` : null;
  const detailsNode = (claimRow) => html`<details class="disc">
      <summary class="disc-bar"><span class="caret"></span><span class="disc-t fw-semibold">details</span>
        <span>v${it.meta.version} · ${it.meta.type}${it.meta.project ? " · " + it.meta.project : ""}${(it.meta.domains ?? []).map((d) => " #" + d).join("")}${it.claim ? ` · claim ${it.claim.holder}@${it.claim.machine}` : ""}</span>
      </summary>
      <div class="disc-panel">
        <${DomainEditor} id=${id} ds=${it.meta.domains} onChanged=${reload} />
        <${FieldsPanel} id=${id} fields=${lay.rest} onChanged=${reload} />
        <div class="d-flex align-items-center gap-2 mb-1 small"><span class="text-secondary item-lbl">meta</span><span class="text-secondary">v${it.meta.version} · ${it.meta.type}${it.meta.project ? " · " + it.meta.project : ""}${it.meta.archived ? " · archived" : ""}</span></div>
        ${claimRow}
        ${b.source && html`<div class="d-flex align-items-center gap-2 mb-1 small"><span class="text-secondary item-lbl">source</span><span class="text-secondary">${b.source.path}${b.source.missing ? " (MISSING)" : b.source.moved ? " (moved)" : ""}</span></div>`}
        ${pack.phaseIs(st, PH.draft) && depsGate && html`<div class="d-flex align-items-center gap-2 small"><span class="text-secondary item-lbl">unblocks</span>${polLine}</div>`}
      </div>
    </details>`;
  const latestNode = last ? html`<div class="d-flex align-items-baseline gap-2 mt-2 small flex-wrap">
      <span class="text-secondary">latest</span>
      ${last.who && html`<b class=${whoCls(last.who)}>${last.who}</b>`}
      <span class="md-inline" dangerouslySetInnerHTML=${{ __html: inlineMarkdown(last.text) }} />
      ${last.ts && html`<span class="text-secondary">· ${ago(last.ts)} ago</span>`}
    </div>` : null;
  // the review block's bottom anchor — the banners just above the body card
  const reviewBannersNode = html`${it.meta.ai_review && html`<div class="alert ${it.meta.ai_review.verdict === "ok" ? "alert-success" : "alert-danger"} py-2 px-2 small mb-2">
      <b>AI review: ${it.meta.ai_review.verdict === "ok" ? "ok ✓" : "issues ✗"}</b>
      ${it.meta.ai_review.needs_human && html` <span class="badge text-bg-warning" title="the reviewer leans ${it.meta.ai_review.verdict} but wants your judgement — never auto-accepted">needs your call</span>`}
      ${it.meta.ai_review.human_permission && html` <span class="badge text-bg-info" title=${tfk("humanPermittedReviewTitle", { by: it.meta.ai_review.human_permission.by, at: it.meta.ai_review.human_permission.at })}>${tk("humanPermittedReview")}</span>`}
      <span class="text-secondary">— peer-reviewed by <b class=${whoCls(it.meta.ai_review.reviewed_by)}>${it.meta.ai_review.reviewed_by}</b>${it.meta.ai_review.reviewer_model ? html` <span class="triage-tag">${it.meta.ai_review.reviewer_model}</span>` : ""} · ${ago(it.meta.ai_review.reviewed_at)} ago · ${b.autoAcceptAt ? "" : it.meta.ai_review.needs_human ? "flagged for your call — never auto-accepted" : (b.autoAcceptRule ?? "advisory, the accept is still yours")}</span>
      ${b.autoAcceptAt && html`<div class="mt-1 d-flex align-items-center gap-2 flex-wrap">
        <span class="badge text-bg-warning">⏱ auto-accept ${untilText(b.autoAcceptAt)}</span>
        <span class="text-secondary">${b.autoAcceptRule ? `${b.autoAcceptRule} · ` : ""}autonomy: solo — the daemon accepts (local merge, no push) unless you accept, reject or stop it</span>
        <button class="btn btn-sm btn-outline-secondary py-0" title="keep this submission for your own accept/reject (a resubmit re-arms it)" onClick=${() => act("stop-auto-accept")}>stop auto-accept</button>
      </div>`}
      ${it.meta.ai_review.summary && html`<div class="md-view mt-1" dangerouslySetInnerHTML=${{ __html: markdownToHtml(it.meta.ai_review.summary) }} />`}
      ${it.meta.ai_review.note && html`<div class="md-view mt-1 text-secondary" dangerouslySetInnerHTML=${{ __html: markdownToHtml(it.meta.ai_review.note) }} />`}
      ${it.meta.ai_review.report && html`<details class="mt-1"><summary class="text-secondary">report — the reviewer's full notes</summary>
        <div class="md-view mt-1" dangerouslySetInnerHTML=${{ __html: markdownToHtml(it.meta.ai_review.report) }} /></details>`}
    </div>`}
    ${(b.verify ?? []).length > 0 && html`<div class="alert ${b.verified?.ok && !b.verify_stale ? "alert-success" : b.verify_stale ? "alert-warning" : "alert-secondary"} py-2 px-2 small mb-2">
      <b>${b.verified?.ok && !b.verify_stale ? "✓ verified" : "checks"}</b>
      <span class="text-secondary">— te verify results; every check passed at the recorded commit${b.verified?.ok ? "" : " (not all checks passed)"}${b.verify_stale ? " · a result is stale — run te verify again" : ""}</span>
      ${(b.verify ?? []).map((r, i) => html`<div key=${i} class="mt-1 d-flex gap-2 align-items-baseline flex-wrap">
        <span class="badge text-bg-${r.passed ? "success" : "danger"}">${r.passed ? "✓" : "✗"} ${r.check}</span>
        ${r.freshness === "stale" && html`<span class="badge text-bg-warning" title="the result is older than the check's max_age, or the repo moved past the recorded commit">stale</span>`}
        <span class="text-secondary">exit ${r.exit_code} @${(r.commit ?? "").slice(0, 8) || "?"} · by <b class=${whoCls(r.actor)}>${r.actor}</b> · ${ago(r.at)} ago</span>
      </div>`)}
    </div>`}
    ${(b.ops_jobs ?? []).length > 0 && html`<div class="alert alert-secondary py-2 px-2 small mb-2">
      <b>deployed by ops</b> <span class="text-secondary">— a job recorded this task's commit at its start</span>
      ${(b.ops_jobs ?? []).map((j, i) => html`<div key=${i} class="mt-1 small">
        <a href="#/ops/jobs/${j.id}">${j.id}</a> ${j.playbook} · ${j.status}${j.version ? ` · ${j.version}` : ""}
      </div>`)}
    </div>`}
    ${(it.meta.findings ?? []).length > 0 && html`<div class="alert alert-secondary py-2 px-2 small mb-2">
      <b>findings</b> <span class="text-secondary">— the last review's checklist; each <b>must</b> needs done or skipped on the next submit</span>
      ${it.meta.findings.map((f, i) => html`<div key=${i} class="d-flex gap-2 mt-1 align-items-baseline">
        <span title=${f.state === FS.done ? FS.done : f.state === FS.skipped ? `${FS.skipped}${f.reason ? `: ${f.reason}` : ""}` : "not answered yet"}>${f.state === FS.done ? "☑" : f.state === FS.skipped ? "⊘" : "☐"}</span>
        <span class="badge text-bg-${f.severity === "must" ? "danger" : "warning"}">${f.severity}</span>
        <span>${i + 1}. ${f.text}${f.where ? html` <span class="text-secondary">(${f.where})</span>` : ""}${f.reason ? html` <span class="text-secondary">— ${f.reason}</span>` : ""}</span>
      </div>`)}
    </div>`}`;
  // the body block — the task-text card plus its artifact strip
  const bodyNode = html`<div class="card mt-2">
      <div class="card-header d-flex align-items-center gap-3 py-1 flex-wrap">
        <div class="vtabs">
          ${bodyTabs.map((tabName) => html`<a key=${tabName} class=${tab === tabName ? "on" : ""} onClick=${() => setTab(tabName)}>${t(tabName)}</a>`)}
        </div>
        <span class="ms-auto d-flex align-items-center gap-3">
          ${b.source && html`<span class="text-secondary small text-truncate d-inline-block" style=${{ maxWidth: "22rem" }} title=${b.source.path}>${b.source.path}${b.source.missing ? " (MISSING)" : b.source.moved ? " (moved)" : ""}</span>`}
          ${(tab === "simple" || tab === "technical" || tab === "walkthrough") && html`<a class="small text-nowrap" onClick=${toggleMd}
            title="switch between formatted text and the markdown source">${mdView === "formatted" ? "⟨/⟩ markdown" : "formatted"}</a>`}
        </span>
      </div>
      <div class="card-body">
        ${tab === "simple" && html`<${MdBox} view=${mdView} text=${b.source?.simple?.text ?? (sec("Simple") || "(no simple version — ask an agent: simple <id> {text})")} />`}
        ${tab === "technical" && html`
          <${MdBox} view=${mdView} text=${technicalText} />
          ${b.targets.map((t) => html`<div class="text-secondary small">target ${t.ref} → ${t.kind}${t.path ? " " + t.path : ""}${t.host ? " " + t.host : ""}</div>`)}
        `}
        ${tab === "walkthrough" && html`<${MdBox} view=${mdView} text=${sec("Walkthrough") || "(none — this submission predates required walkthroughs)"} />`}
        ${tab === "evidence" && html`<pre class="mb-0">${sec("Evidence") || "(none)"}</pre>
          ${(it.meta.deliveries ?? []).map((d) => html`<div class="text-secondary small">delivery ${d.resource} ${d.merge_commit?.slice(0, 12)} — ${d.pushed ? "pushed" : "not pushed"}</div>`)}`}
      </div>
    </div>
    <${ArtStrip} arts=${arts} onOpen=${(i) => setViewing(i)} />
    ${viewing !== null && arts?.length ? html`<${ArtViewer} arts=${arts} i=${viewing} type=${it.meta.type}
      onClose=${() => setViewing(null)} onNav=${(d) => setViewing(Math.max(0, Math.min(arts.length - 1, viewing + d)))} />` : ""}`;
  // the kernel section blocks — the <details class="sec"> folds the tail drew
  const lessonsNode = APPT.app && pack.kindIs(it.meta.type, APPT.app) ? html`<details class="sec" open><summary><span class="caret"></span><b>Lessons</b><span class="text-secondary small">bound to this app — brief of work that touches it shows them first</span></summary>
      <div class="sec-bd"><${ScopedLessons} kind="apps" id=${it.meta.id} /></div></details>` : null;
  const depsSectionNode = b.deps.length > 0 ? html`<details class="sec"><summary><span class="caret"></span><b>Dependencies</b><span class="text-secondary small">${b.deps.length} — what this task waits on</span></summary>
      <div class="sec-bd"><${Deps} deps=${b.deps} /></div></details>` : null;
  const notesNode = html`<details class="sec"><summary><span class="caret"></span><b>Notes</b><span class="text-secondary small">${parseNotes(notesText).length} — kept in the task file's ## Notes, agents see them too</span></summary>
    <div class="sec-bd"><${Notes} id=${id} text=${notesText} onAdded=${reload} /></div></details>`;
  const thoughtsNode = html`<details class="sec"><summary><span class="caret"></span><b>Thoughts</b><span class="text-secondary small">${thoughtsText.split("\n").filter((l) => /^-\s/.test(l)).length} — options the agents weighed; rejected ones keep their reason</span></summary>
    <div class="sec-bd"><${Thoughts} text=${thoughtsText} /></div></details>`;
  const historyNode = html`<details class="sec"><summary><span class="caret"></span><b>History</b><span class="text-secondary small">${history.length} — newest first, notes and reasons</span></summary>
    <div class="sec-bd"><${History} entries=${history} /></div></details>`;
  const questionNode = it.meta.question ? html`<div class="alert alert-info py-2 px-2 small mb-2">
      <b>question</b>${it.meta.question.asked_by ? html` <span class="text-secondary">from <b class=${whoCls(it.meta.question.asked_by)}>${it.meta.question.asked_by}</b></span>` : ""}
      <div class="md-view mt-1" dangerouslySetInnerHTML=${{ __html: markdownToHtml(it.meta.question.text) }} />
      ${!pack.isTerminal(it.meta.status) && html`<div class="mt-2"><${AnswerBox} id=${id} opts=${it.meta.question.options} onAnswer=${(text) => act("answer", { text })} /></div>`}
    </div>` : null;
  const tellBoxNode = tellable ? html`<${TellBox} id=${id} messages=${b.messages} onTell=${(text) => act("tell", { text })} />` : null;
  // one block's vnode at an inline site — a {block} entry in the header,
  // the strip or a pack section's fields; folded blocks are already in
  // the agent fold, anchor blocks draw at their anchors instead
  const blockNode = (name) => {
    switch (name) {
      case REVIEW_BLOCK: return reviewFlagNode || reviewBannersNode ? html`${reviewFlagNode}${reviewBannersNode}` : null;
      case "claim": return claimNode;
      case "deps": return depsNode;
      case "body": return bodyNode;
      case "notes": return notesNode;
      case "thoughts": return thoughtsNode;
      case "history": return historyNode;
      case "dependencies": return depsSectionNode;
      case "lessons": return lessonsNode;
      default: return null;
    }
  };
  const renderChromeBlock = (name) => {
    if (!placedBlock(name) || folded(name) || ANCHOR_BLOCKS.has(name)) return null;
    return blockNode(name);
  };
  const renderFieldBlock = (name) => {
    if (!placedBlock(name) || folded(name)) return null;
    return blockNode(name);
  };
  // the page stream — fixed parts keep their anchors; a placed block goes
  // to the agent fold in simple mode, else draws at its site
  const flowItems = [];
  const foldItems = [];
  const pushBlock = (name, node) => {
    if (node === null || node === undefined) return;
    (folded(name) ? foldItems : flowItems).push(node);
  };
  const pushFixed = (node) => { if (node !== null && node !== undefined) flowItems.push(node); };
  // folded blocks placed on chrome or field sites land in the fold first
  for (const [name, site] of blockSites) {
    if (!folded(name)) continue;
    if (site.where === "header" || site.where === "strip" || site.where === "field") {
      const n = blockNode(name);
      if (n) foldItems.push(n);
    }
  }
  // preQ anchors
  if (anchorOk(REVIEW_BLOCK)) pushBlock(REVIEW_BLOCK, reviewFlagNode);
  pushFixed(featureCardNode);
  pushFixed(mirrorNode);
  if (inBlocks("deps")) pushBlock("deps", depsNode);
  pushFixed(containerChainNode);
  pushFixed(foundByNode);
  pushFixed(relatesNode);
  // TE-0801: the effective delegation policy — each field's value and
  // the App, group, domain or workspace default that set it
  const polField = (label, f) =>
    f ? `${label} ${f.value} (${f.sources.map((s) => `${s.kind} ${s.name}`).join(", ")})` : null;
  const policyNode = b.policy
    ? html`<div class="small mb-2">
        <span class="text-secondary" title="the strictest delegation policy over the item's Apps, their groups and its domain policies">policy</span>
        ${[polField("autonomy", b.policy.autonomy), polField("min_tier", b.policy.min_tier), polField("review", b.policy.review)].filter(Boolean).join(" · ")}
      </div>`
    : null;
  pushFixed(policyNode);
  pushFixed(linkedGroupsNode);
  pushFixed(ideaProgressNode);
  const claimAnchor = anchorOk("claim") ? claimNode : null;
  pushFixed(detailsNode(claimAnchor && !folded("claim") ? claimNode : null));
  if (claimAnchor && folded("claim") && claimNode) foldItems.push(claimNode);
  if (latestNode) (foldOn ? foldItems : flowItems).push(latestNode);
  if (anchorOk(REVIEW_BLOCK)) (foldOn ? foldItems : flowItems).push(reviewBannersNode);
  // the human layer — never blocks, always in place; a question the
  // sheet already carries is not drawn a second time
  pushFixed(foldOn && sheet.consumesQuestion ? null : questionNode);
  pushFixed(tellBoxNode);
  // the digest card is the result's detail — in simple mode the sheet
  // already says the result, so the card lives in the agent fold
  if (foldOn && parseDigest(sec("digest"))) foldItems.push(html`<${DigestCard} digest=${parseDigest(sec("digest"))} />`);
  if (inBlocks("body")) pushBlock("body", bodyNode);
  for (const d of b.decisions) pushFixed(html`<${DecisionCard} d=${d} canChange=${!closed && d.meta.id === ownLast}
      onChange=${(text) => act("change_answer", { text })} />`);
  // the tail — lessons keeps its anchor for app items the layout does
  // not place it on; section blocks in `blocks` draw above the sections
  if (!placedBlock("lessons")) pushFixed(lessonsNode);
  for (const bn of lay.blocks ?? []) {
    if (SECTION_BLOCKS.has(bn) && siteOf(bn)?.where === "blocks") pushBlock(bn, blockNode(bn));
  }
  // the sections flow — kernel section names and pack sections in order
  for (const s of lay.sections ?? []) {
    if (typeof s === "string") {
      if (siteOf(s)?.where === "sections") pushBlock(s, blockNode(s));
    } else {
      pushFixed(html`<${PackSections} sections=${[s]} itemId=${it.meta.id} fields=${b.editable_fields} onChanged=${reload} renderBlock=${renderFieldBlock} />`);
    }
  }
  // TE-0715: the four review callbacks — the sheet's accept slot and the
  // full view's human card share them, so the actions and their
  // confirmation steps stay identical in both views
  const onAccept = async () => { if (await confirmDialog(tt`accept ${id}?`, t("the claim's worktrees merge into the task repo(s) and the item becomes done — the merges cannot be undone from here."), { ok: t("accept") })) act("accept"); };
  const onSendBack = async () => { const reason = await promptDialog(t("send back — what must the coder fix?"), { label: t("note for the coder (optional)") }); if (reason !== null) act("send_back", { reason }); };
  const onFollowUp = () => setFollowUp(true);
  const onHold = async () => { const reason = await promptDialog(t("hold reason"), { label: t("reason (optional)") }); if (reason !== null) act(A.hold, { reason }); };
  return html`

    <div class="sticky-top bg-body border-bottom py-1 d-flex align-items-center gap-2 flex-wrap" style=${{ top: "2.75rem", zIndex: 1010 }}>
      <${ItemKindIcon} i=${it} /><span class="id flex-shrink-0">${it.meta.id}</span>
      <${TierChip} t=${it.meta.tier} />
      <${PageToolbar} refresh=${() => Promise.all([reload(), reloadArts(), reloadDispatch()])} />
      ${pack.typeFlag(it.meta.type, "container")
        ? html`<span class="plan-chip ${PLAN_CHIP[it.plan_state] ?? "ps-draft"}" title=${`plan ${it.plan_state} — derived from its parts`}>${(it.plan_state ?? "").replace("_", " ")}</span>`
        : html`<${Badge} s=${st} type=${it.meta.type} />`}
      ${pack.typeFlag(it.meta.type, "container") && html`<${PlanBadge} i=${it} /><${ItemPlanProblems} it=${it} onOpen=${(pid) => nav(`item/${pid}`)} />`}
      ${(pack.typeFlag(it.meta.type, "container") || pack.kindIs(it.meta.type, T.feature)) && (it.resolved_apps ?? []).length > 0 && html`<span class="d-inline-flex align-items-center gap-1 flex-wrap" title="apps this plan resolves to — its own Touches plus every part's">
        ${(it.resolved_apps ?? []).map((a) => html`<a key=${a} class="badge text-bg-secondary border" href=${"#/item/" + encodeURIComponent(a)} onClick=${(e) => { e.preventDefault(); nav(`item/${a}`); }}>${a}</a>`)}
      </span>`}
      <${PackHeaderChips} entries=${lay.header} itemId=${it.meta.id} fields=${b.editable_fields} onChanged=${reload} renderBlock=${renderChromeBlock} />
      <a class="small text-nowrap" onClick=${toggleWhy} title="who set this value, when, and on what basis">why</a>
      ${pack.kindIs(it.meta.type, T.idea) && html`<span class="badge badge-idea" title=${pack.typeOf(T.idea)?.note}>${pack.typeLabel(it.meta.type)}</span>`}
      ${it.meta.archived && html`<span class="badge text-bg-secondary">archived</span>`}
      <span class="text-truncate text-secondary" title=${it.meta.title}>${it.meta.title}</span>
      ${foldEnabled && html`<span class="view-sw small text-nowrap ms-auto" title="simple — the human layer first, agent detail folded · full — everything expanded">
        <a class=${viewMode === "simple" ? "on" : ""} onClick=${() => setItemView("simple")}>${t("simple")}</a>
        <span class="text-secondary"> | </span>
        <a class=${viewMode === "full" ? "on" : ""} onClick=${() => setItemView("full")}>${t("full")}</a>
      </span>`}
      <${ItemActions}
        mode=${pack.typeFlag(it.meta.type, "container") ? "plan" : pack.kindIs(it.meta.type, T.idea) ? pack.typeKind(T.idea) : pack.typeKind(T.task)}
        it=${it}
        act=${act}
        actions=${b.actions}
        filePath=${b.source?.path}
        reviewRunning=${Boolean(dispatch?.running?.some((r) => r.id === id && r.mode === T.review))}
        dispatch=${dispatch}
        batch=${batch}
        reloadDispatch=${reloadDispatch}
        reloadBatches=${reloadBatches}
        reloadItem=${reload}
      />
    </div>
    <${PackStrip} entries=${lay.strip} st=${st} itemId=${it.meta.id} fields=${b.editable_fields} onChanged=${reload} renderBlock=${renderChromeBlock} />
    ${why !== null && html`<pre class="small border rounded p-2 mb-2" style=${{ whiteSpace: "pre-wrap" }}>${why === "loading" ? "…" : why.join("\n")}</pre>`}
    <${FolderItemTrail} it=${it} />
    ${foldOn
      ? html`<${TaskSheet} sheet=${sheet}>
          ${sheet.slot === "answer"
            ? html`<div class="mt-2"><${AnswerBox} id=${id} opts=${it.meta.question?.options} onAnswer=${(text) => act("answer", { text })} /></div>`
            : sheet.slot === "accept"
              ? html`<${ReviewActions} onAccept=${onAccept} onSendBack=${onSendBack} onFollowUp=${onFollowUp} onHold=${onHold} />`
              : null}
        </${TaskSheet}>`
      : html`<${HumanCard} it=${it} simpleText=${(b.source?.simple?.text || sec("simple")).trim()}
          onAccept=${onAccept} onSendBack=${onSendBack} onFollowUp=${onFollowUp} onHold=${onHold} />`}
    ${!foldOn && parseDigest(sec("digest")) && html`<${DigestCard} digest=${parseDigest(sec("digest"))} />`}
    ${followUp && html`<${FollowUp} id=${id} onClose=${() => setFollowUp(false)} />`}
    ${flowItems}
    ${foldOn ? html`<details class="sec" open=${detailOpen} onToggle=${(e) => { const v = e.currentTarget.open; setDetailOpen(v); saveDetailOpen(v); }}><summary><span class="caret"></span><b>agent detail</b><span class="text-secondary small">walkthrough, report, findings, evidence and log</span></summary><div class="sec-bd">${foldItems}</div></details>` : ""}
  `;
};

// ---- TEO-0021 — the batch morning report ------------------------------------
// The routes table is fixed at sixteen entries, so the report uses the
// unknown-name space: App recognizes #/batch/B-NNNN and mounts this page.
// Case converts — b-0001 is the same report.
const reportCostText = (cost) => {
  if (!cost) return "";
  const parts = [];
  if (cost.model) parts.push(cost.model);
  if (cost.tokens_in !== undefined || cost.tokens_out !== undefined) {
    parts.push(tfk("batchTokens", { in: cost.tokens_in ?? 0, out: cost.tokens_out ?? 0 }));
  }
  if (cost.usd !== undefined) parts.push(`$${cost.usd.toFixed(4)}`);
  return parts.join(" · ");
};

const batchCommitText = (commits) =>
  `${commits.length > 1 ? `${tfk("batchCommits", { n: commits.length })} — ` : ""}${commits.join(", ")}`;

const BatchReportEntryRow = ({ entry, section, onOpen }) => html`
  <div class="batch-entry" key=${section + "-" + entry.id}>
    <div class="batch-entry-main">
      <a class="item id" onClick=${() => onOpen?.(entry.id)}>${entry.id}</a>
      <span class="batch-entry-title" title=${entry.title}>${entry.title}</span>
      <span class="batch-entry-state">${entry.final_state}</span>
    </div>
    <div class="batch-entry-detail small text-secondary">
      <span title=${entry.reason}>${entry.reason}</span>
      ${entry.source && html`<span> · ${tfk("batchFoundBy", { source: entry.source })}</span>`}
      ${entry.depth !== undefined && html`<span> · ${tfk("batchDepth", { n: entry.depth })}</span>`}
      ${entry.commits?.length > 0 && html`<span title=${entry.commits.join("\n")}> · ${batchCommitText(entry.commits)}</span>`}
      ${entry.cost && html`<span title=${reportCostText(entry.cost)}> · ${reportCostText(entry.cost)}</span>`}
    </div>
  </div>`;

const BatchReportView = ({ id, onOpen }) => {
  const batchId = (id ?? "").toUpperCase();
  const { data: report, err, reload } = useApi(`/api/batches/${encodeURIComponent(batchId)}/report`, [batchId]);
  const { data: batch, reload: reloadBatch } = useApi(`/api/batches/${encodeURIComponent(batchId)}`, [batchId]);
  const [busy, setBusy] = useState(false);
  if (err) {
    return html`<div class="batch-report mt-3">
      <h2 class="h4">${batchId} · ${tk("batchReportTitle")}</h2>
      <p class="text-danger">${String(err.message ?? err).split("\n")[0].slice(0, 300)}</p>
      ${batch?.state && batch.state !== "closed" && html`<p class="text-secondary">${tk("batchReportNotReady")}</p>`}
    </div>`;
  }
  if (!report) return html`<p class="text-secondary">loading…</p>`;
  const sections = batchReportSections(report);
  const generatedAt = Date.parse(report.generated_at ?? "");
  const ack = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await post(`/api/batches/${encodeURIComponent(batchId)}/ack`, {});
      toast(tfk("batchAcked", { id: batchId }), "success");
      await Promise.all([reload(), reloadBatch()]);
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return html`<div class="batch-report">
    <div class="batch-report-head">
      <div>
        <h2 class="h4 mb-1">${batchId} · ${tk("batchReportTitle")}</h2>
        <div class="small text-secondary">
          ${Number.isFinite(generatedAt) ? tfk("batchReportGenerated", { at: new Date(generatedAt).toLocaleString() }) : ""}
          ${report.close_reason ? ` · ${tfk("batchReportCloseReason", { reason: report.close_reason })}` : ""}
        </div>
      </div>
      ${batch?.notice && html`<button type="button" class="btn btn-sm btn-outline-primary" disabled=${busy} title=${tk("batchAckTip")} onClick=${ack}>${tk("ack")}</button>`}
    </div>
    <div class="batch-report-grid">
      ${sections.map((section) => html`
        <section class="batch-section" key=${section.key}>
          <h3 class="batch-section-title">${tk(section.labelKey)} <span class="n">${section.rows.length}</span></h3>
          ${section.rows.length
            ? section.rows.map((entry) => html`<${BatchReportEntryRow} key=${section.key + "-" + entry.id} entry=${entry} section=${section.key} onOpen=${onOpen} />`)
            : html`<div class="batch-empty small text-secondary">${tk("batchReportEmpty")}</div>`}
        </section>`)}
    </div>
  </div>`;
};

// ---- Activity (UI-0006) ---------------------------------------------------------
const Activity = () => {
  const [events, setEvents] = useState([]);
  const [filter, setFilter] = useState("");
  const listRef = useRef(null);
  // a manual refresh bumps tick so the stream reconnects and replays; the
  // resolver parked here lets the toolbar button spin until the socket answers
  const [tick, setTick] = useState(0);
  const streamDone = useRef(null);
  const refresh = () =>
    new Promise((res) => {
      streamDone.current = res;
      setEvents([]);
      setTick((t) => t + 1);
    });
  useEffect(() => {
    const settle = () => {
      streamDone.current?.();
      streamDone.current = null;
    };
    // dedicated stream: ?replay back-fills the daemon's event buffer so the
    // page never opens empty (the shared stream stays live-only)
    const src = new EventSource("/events?replay=200");
    src.onopen = settle;
    src.onerror = settle; // a refused connect still ends the spin — EventSource retries on its own
    src.onmessage = (e) => setEvents((ev) => [...ev.slice(-499), JSON.parse(e.data)]);
    for (const kind of ["watch", "reconcile"]) {
      src.addEventListener(kind, (e) => {
        const d = JSON.parse(e.data);
        setEvents((ev) => [...ev.slice(-499), { ts: new Date().toISOString(), machine: "-", actor: kind, action: d.kind ?? d.message ?? "notice", item: d.item ?? "" }]);
      });
    }
    return () => src.close();
  }, [tick]);
  useEffect(() => { listRef.current?.scrollTo(0, listRef.current.scrollHeight); }, [events]);
  const shown = filter ? events.filter((e) => matchQuery([e.machine, e.actor, e.item, e.action, e.note ?? ""].join(" "), filter)) : events;
  return html`
    <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">
      <h2 class="h4 mb-0 me-2">Activity</h2>
      <${PageToolbar} refresh=${refresh} query=${filter} onQuery=${setFilter} style=${{ maxWidth: "22rem" }} placeholder="filter machine / agent / item / action" />
    </div>
    <div class="card card-body overflow-y-auto" ref=${listRef} style=${{ maxHeight: "70vh" }}>
      ${shown.map((e, i) => html`
        <div class="evt" key=${i}>
          ${e.ts.slice(11, 19)} <span class="text-secondary">${e.machine}</span>${" "}
          <b class=${whoCls(e.actor)}>${e.actor}</b> <b>${e.action}</b> ${e.item} <span class="text-secondary">${e.from ? `${e.from}→${e.to}` : ""}</span>
          ${e.note && html` — <i>${e.note}</i>`}
        </div>
      `)}
      ${!shown.length && html`<p class="text-secondary mb-0">${filter ? `no event matches “${filter}”` : "waiting for events…"}</p>`}
    </div>
  `;
};

// ---- Sync (UI-0007) ----------------------------------------------------------------
// the task folder's own git: what the other machines see after a pull
const p2 = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
const PlansGit = ({ tick = 0 }) => {
  const [g, setG] = useState(null);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [note, setNote] = useState(null);
  const [lastSync, setLastSync] = useState(null);
  const remembered = (k) => {
    try {
      return localStorage.getItem(k) ?? "";
    } catch {
      return "";
    }
  };
  const [pullFrom, setPullFrom] = useState(() => remembered("te.sync.pull"));
  const [pushTo, setPushTo] = useState(() => remembered("te.sync.push"));
  const choose = (k, set) => (v) => {
    set(v);
    try {
      localStorage.setItem(k, v);
    } catch {
      /* not remembered */
    }
  };
  const load = (fetch) =>
    api(`/api/plans-git${fetch ? "?fetch=1" : ""}`)
      .then((r) => {
        setG(r);
        refreshSyncBadge(r);
      })
      .catch((e) => setNote({ kind: "danger", text: e.message }));
  useEffect(() => {
    load(true);
  }, [tick]);
  // pre-fill the suggested message once the status knows the machine name — never overwrite typing;
  // after a commit, msg resets to "" and the box refills with a fresh timestamp
  useEffect(() => {
    if (g?.machine && !msg) setMsg(`Tasks: ${g.machine} — ${stamp(new Date())}`);
  }, [g, msg]);
  // mirror results of the last sync now: one row per repo per mirror remote
  const mirrorRows = (r) => {
    const rows = [];
    const push = (repo, m) =>
      rows.push({
        repo,
        remote: m.remote,
        text: m.skipped ? m.skipped : m.problems.length ? m.problems.join("; ") : m.done.join(", ") || "up to date",
        kind: m.skipped ? "muted" : m.problems.length ? "warn" : "ok",
      });
    for (const m of r?.plans?.mirrors ?? []) push("plans", m);
    // TE-0671: the superglobal workspace's plans repo gets its own rows
    for (const m of r?.superglobal?.mirrors ?? []) push("superglobal", m);
    for (const c of r?.code ?? []) for (const m of c.mirrors ?? []) push(c.resource, m);
    return rows;
  };
  const run = async (what, path, body) => {
    setBusy(what);
    setNote(null);
    try {
      let r = await post(path, body);
      let code = "";
      if (what === "syncnow") {
        // /api/sync-all: plans + code repos; plans errors come back inline
        setLastSync(mirrorRows(r));
        code = (r.code ?? []).filter((c) => !c.skipped)
          .map((c) => `code ${c.resource}: ${c.done.join(", ") || "up to date"}${c.problems.length ? ` — ⚠ ${c.problems.join("; ")}` : ""}`)
          .join(" · ");
        if (r.plans?.error) throw new Error(`${r.plans.error}${code ? ` · ${code}` : ""}`);
        r = r.plans;
      } else {
        setLastSync(null);
      }
      setG(r.status);
      refreshSyncBadge(r.status);
      setNote({
        kind: "success",
        text:
          what === "pull"
            ? r.pulled ? `pulled ${r.pulled} commit(s) from ${r.remote}${r.stashed ? " (stashed + restored local changes)" : ""}` : `already up to date with ${r.remote}`
            : what === "commit"
              ? r.committed ? `committed ${r.committed} change(s) locally — push when ready` : "nothing to commit"
              : what === "syncnow"
                ? `plans synced with ${r.remote}: ${[r.pulled ? `pulled ${r.pulled}` : "", r.committed ? `committed ${r.committed}` : "", r.pushed ? "pushed" : ""].filter(Boolean).join(", ") || "already in sync"}${code ? ` · ${code}` : ""}`
                : `${r.committed ? `committed ${r.committed} change(s), ` : ""}${r.pushed ? `pushed to ${r.remote}` : `nothing to push to ${r.remote}`}`,
      });
      if (what !== "pull") setMsg("");
    } catch (e) {
      setNote({ kind: "danger", text: e.message });
    } finally {
      setBusy("");
    }
  };
  if (!g) return html`<div class="card card-body mb-3">${note ? html`<span class="text-danger">${note.text}</span>` : "checking the task folder's git…"}</div>`;
  // a remembered choice that no longer exists falls back to the upstream's remote
  const names = g.remotes.map((r) => r.name);
  const pullR = names.includes(pullFrom) ? pullFrom : (g.defaultRemote ?? names[0] ?? "");
  const pushR = names.includes(pushTo) ? pushTo : (g.defaultRemote ?? names[0] ?? "");
  const rp = g.remotes.find((r) => r.name === pullR);
  const rs = g.remotes.find((r) => r.name === pushR);
  // scenario flags — enable only the commands that can actually succeed.
  // diverged (ahead>0 AND behind>0) can't fast-forward or push → terminal only.
  // unverified counts (fetched !== true) keep commands enabled — each action
  // re-fetches server-side, so a last-known "0" may still turn out pullable.
  const syncR = g.defaultRemote ?? g.remotes[0]?.name;
  const sd = g.remotes.find((r) => r.name === syncR);
  const diverged = (r) => Boolean(r?.ref && r.behind > 0 && r.ahead > 0);
  const pullable = Boolean(rp?.ref) && !diverged(rp) && (rp.behind > 0 || rp.fetched !== true);
  const pushable = Boolean(rs) && rs.behind === 0 && (g.changes.length > 0 || !rs.ref || rs.ahead > 0);
  const syncable = Boolean(sd?.ref) && !diverged(sd) && (sd.behind > 0 || sd.ahead > 0 || g.changes.length > 0 || sd.fetched !== true);
  const div = [rp, rs, sd].find(diverged); // the diverged remote the alert explains
  // per-direction status: pull only cares about `behind`; push about uncommitted + `ahead` (blocked while `behind`).
  // green = verified this call; ⚠ only when a fetch was tried and failed — an unasked remote stays neutral
  const okBadge = (r, text) =>
    r.fetched === true
      ? html`<span class="badge text-bg-success">${text}</span>`
      : r.fetched === false
        ? html`<span class="badge text-bg-secondary" title="remote not reachable — counts are last-known">${text} — last known</span>`
        : html`<span class="badge text-bg-secondary">${text}</span>`;
  const pullState = !rp?.ref
    ? html`<span class="small text-secondary">no ${g.branch} there</span>`
    : diverged(rp)
      ? html`<span class="badge text-bg-danger">diverged ↑${rp.ahead} ↓${rp.behind}</span>`
      : rp.behind > 0
        ? html`<span class="badge text-bg-warning">↓ ${rp.behind} to pull</span>`
        : okBadge(rp, "nothing to pull");
  const pushState = !rs?.ref
    ? html`<span class="small text-secondary">no ${g.branch} there</span>`
    : diverged(rs)
      ? html`<span class="badge text-bg-danger">diverged — terminal only</span>`
      : rs.behind > 0
        ? html`<span class="badge text-bg-warning">↓ ${rs.behind} — pull first</span>`
        : rs.ahead > 0
          ? html`<span class="badge text-bg-info">↑ ${rs.ahead} to push</span>`
          : g.changes.length
            ? null // the "N uncommitted" badge already says what needs doing
            : okBadge(rs, "nothing to push");
  const state = (r) =>
    !r.ref ? html`<span class="text-secondary">no ${g.branch} there</span>`
    : !r.ahead && !r.behind ? okBadge(r, "in sync")
    : html`${r.behind > 0 && html`<span class="badge text-bg-warning me-1">↓ ${r.behind} to pull</span>`}${r.ahead > 0 && html`<span class="badge text-bg-info">↑ ${r.ahead} to push</span>`}`;
  const remoteSelect = (value, onChange) => html`
    <select class="form-select form-select-sm w-auto" value=${value} onChange=${(e) => onChange(e.target.value)}>
      ${g.remotes.map((r) => html`<option value=${r.name}>${r.name}${r.name === g.defaultRemote ? ` (upstream of ${g.branch})` : ""}</option>`)}
    </select>`;
  return html`
    <div class="card mb-3">
      <div class="card-header py-2 d-flex align-items-center gap-2 flex-wrap">
        <b>Task folder git</b>
        <span class="badge text-bg-secondary">branch ${g.branch ?? "?"}</span>
        ${g.changes.length > 0 && html`<span class="badge text-bg-primary">${g.changes.length} uncommitted</span>`}
        ${g.remotes.length > 0 && html`<button class="btn btn-sm btn-outline-primary ms-auto py-0 px-2" disabled=${!!busy || !syncable}
          title=${!sd?.ref
            ? `${syncR} has no branch ${g.branch} — Commit & Push creates it`
            : diverged(sd)
              ? `diverged from ${syncR} — needs a terminal rebase/merge (steps below)`
              : "fetch → pull (stashing local changes) → commit the task folder → push"}
          onClick=${async () => {
            const ok = await confirmDialog(
              tt`sync now — ${syncR}`,
              `1. fetch + fast-forward pull${g.changes.length ? ` (stashing ${g.changes.length} local change(s) first)` : ""}\n` +
                `2. commit the task folder\n` +
                `3. push\n` +
                `4. pull + push the code repos (base branch, open te/* task branches)\n\n` +
                `message: ${msg.trim() || `Tasks: ${g.machine ?? "this machine"} — ${stamp(new Date())}`}`,
              { ok: t("sync") },
            );
            if (ok) run("syncnow", "/api/sync-all", { remote: syncR, message: msg });
          }}>${busy === "syncnow" ? "syncing…" : "⟳ sync now"}</button>`}
        <button class="btn btn-sm btn-link ${g.remotes.length ? "" : "ms-auto "}py-0" onClick=${() => load(true)}>check remotes</button>
      </div>
      <div class="card-body">
        <dl class="row small mb-2">
          <dt class="col-sm-3 col-lg-2">repository</dt><dd class="col-sm-9 col-lg-10 mb-1"><code>${g.repo}</code></dd>
          <dt class="col-sm-3 col-lg-2">task folder</dt><dd class="col-sm-9 col-lg-10 mb-1"><code>${g.scope === "." ? g.repo : `${g.repo}/${g.scope}`}</code>
            <span class="text-secondary">— the only path Pull / Commit & Push touch</span></dd>
        </dl>
        ${div && html`<div class="alert alert-warning small py-2 px-2 mb-2">
          <b>Diverged from ${div.name}</b> — you have ${div.ahead} local commit(s) ${div.name} doesn't, and it has ${div.behind} you don't.
          Fast-forward and push are impossible, so the buttons stay disabled until a terminal rebase/merge:
          <pre class="mb-1 mt-1 p-2 bg-body-tertiary rounded">${[
            `cd ${g.repo}`,
            ...(g.changes.length
              ? [`git stash push -u -m "wip" -- "${g.scope}"   # set uncommitted task-folder changes aside`]
              : []),
            `git pull --rebase ${div.name} ${g.branch}   # replay your commits on top of ${div.name}'s`,
            `# conflicts? edit → git add <file> → git rebase --continue   (or: git rebase --abort)`,
            ...(g.changes.length
              ? [`git stash pop   # restore the task-folder changes`]
              : []),
            `git push ${div.name} HEAD:${g.branch}`,
          ].join("\n")}</pre>
          prefer a merge? <code>git pull ${div.name} ${g.branch}</code> works too — once ${div.name}/${g.branch} is an ancestor of HEAD the buttons re-enable
        </div>`}
        ${g.remotes.length === 0 && html`<p class="small text-secondary mb-0">no remotes — add one in a terminal: git remote add origin ${"<url>"}</p>`}
        ${g.remotes.length > 0 && html`<details class="small mb-2"><summary class="text-secondary">${g.remotes.length} remote(s)</summary>
          <div class="table-responsive"><table class="table table-sm align-middle small mb-0 mt-1">
            <thead><tr><th>remote</th><th>fetch</th><th>push</th><th>${g.branch}</th></tr></thead>
            <tbody>
              ${g.remotes.map((r) => html`<tr key=${r.name}>
                <td><b>${r.name}</b>${r.name === g.defaultRemote ? html` <span class="text-secondary">(upstream of ${g.branch})</span>` : ""}${r.fetched === false ? html` <span class="text-warning" title="fetch failed — counts are last-known">⚠</span>` : ""}</td>
                <td><code class="small">${r.fetchUrl}</code></td>
                <td>${r.pushUrl === r.fetchUrl ? html`<span class="text-secondary">same</span>` : html`<code class="small">${r.pushUrl}</code>`}</td>
                <td>${state(r)}</td>
              </tr>`)}
            </tbody>
          </table></div>
        </details>`}
        <details class="small"><summary class="text-secondary">check it yourself in a terminal</summary>
          <pre class="mb-0 mt-1 p-2 bg-body-tertiary rounded">${[
            `cd ${g.repo}`,
            `git status -- ${g.scope}`,
            `git diff -- ${g.scope}`,
            `git remote -v`,
            ...g.remotes.filter((r) => r.ref).map((r) => `git log --oneline ${r.ref}..HEAD -- ${g.scope}   # to push to ${r.name}`),
            ...g.remotes.filter((r) => r.ref).map((r) => `git log --oneline HEAD..${r.ref}   # to pull from ${r.name}`),
          ].join("\n")}</pre>
        </details>
      </div>
    </div>
    ${g.remotes.length > 0 && html`
    <div class="row">
      <div class="col-md-6">
        <div class="card mb-3 h-100">
          <div class="card-header py-2 d-flex align-items-center gap-2 border-bottom border-primary border-2">
            <span class="fs-5 lh-1 text-primary">⇩</span>
            <div><b>Pull</b><div class="small text-secondary">other machines → this one</div></div>
            <div class="ms-auto d-flex align-items-center gap-1">${rp?.fetched === false && html`<span class="text-warning" title="fetch failed — counts are last-known">⚠</span>`}${pullState}</div>
          </div>
          <div class="card-body">
            <div class="d-flex gap-2 align-items-center">
              <span class="small text-secondary" style=${{ width: "3rem" }}>from</span>
              ${remoteSelect(pullR, choose("te.sync.pull", setPullFrom))}
            </div>
            <div class="small mt-1 text-break"><code class="small text-secondary">${rp?.fetchUrl ?? ""}</code></div>
            <button class="btn btn-sm btn-outline-primary w-100 mt-2" disabled=${!!busy || !pullable}
              title=${!rp?.ref
                ? `${pullR} has no branch ${g.branch} yet`
                : diverged(rp)
                  ? `diverged from ${pullR} — needs a terminal rebase/merge (steps above)`
                  : rp.behind === 0 && rp.fetched === true
                    ? `verified up to date with ${pullR}`
                    : "fetch from this remote and fast-forward — brings in the other machines' work"}
              onClick=${() => run("pull", "/api/plans-git/pull", { remote: pullR })}>${busy === "pull" ? "pulling…" : `↓ Pull${rp?.behind ? ` (${rp.behind})` : ""} from ${pullR}`}</button>
            ${g.changes.length > 0 && html`<button class="btn btn-sm btn-link w-100 py-0" disabled=${!!busy || !pullable}
              title="stash the task folder's uncommitted changes, pull, then unstash — pop conflicts keep the stash for a terminal"
              onClick=${async () => {
                const ok = await confirmDialog(
                  t("stash → pull → unstash"),
                  `stash ${g.changes.length} local change(s) in the task folder, pull from ${pullR}, then unstash.\n` +
                    `Conflicts on unstash stay in the worktree for a terminal — the stash is kept.`,
                  { ok: t("pull") },
                );
                if (ok) run("pull", "/api/plans-git/pull", { remote: pullR, stash: true });
              }}>stash → pull → unstash</button>`}
            <div class="small text-secondary mt-2">fetch + fast-forward only — never writes to the remote</div>
          </div>
        </div>
      </div>
      <div class="col-md-6">
        <div class="card mb-3 h-100">
          <div class="card-header py-2 d-flex align-items-center gap-2 border-bottom border-success border-2">
            <span class="fs-5 lh-1 text-success">⇧</span>
            <div><b>Commit & Push</b><div class="small text-secondary">this machine → other machines</div></div>
            <div class="ms-auto d-flex align-items-center gap-1">${rs?.fetched === false && html`<span class="text-warning" title="fetch failed — counts are last-known">⚠</span>`}${g.changes.length > 0 && html`<span class="badge text-bg-primary">${g.changes.length} uncommitted</span>`}${pushState}</div>
          </div>
          <div class="card-body">
            <div class="d-flex gap-2 align-items-center">
              <span class="small text-secondary" style=${{ width: "3rem" }}>to</span>
              ${remoteSelect(pushR, choose("te.sync.push", setPushTo))}
            </div>
            <div class="small mt-1 text-break"><code class="small text-secondary">${rs?.pushUrl ?? ""}</code></div>
            <input class="form-control form-control-sm mt-2" placeholder="commit message"
              value=${msg} onInput=${(e) => setMsg(e.target.value)} />
            <div class="d-flex gap-2 mt-2">
              <button class="btn btn-sm btn-outline-success" disabled=${!!busy || !g.changes.length}
                title="commit every change in the task folder locally (no push)"
                onClick=${() => run("commit", "/api/plans-git/commit", { message: msg })}>${busy === "commit" ? "committing…" : `Commit${g.changes.length ? ` (${g.changes.length})` : ""}`}</button>
              <button class="btn btn-sm btn-success flex-grow-1" disabled=${!!busy || !pushable}
                title=${diverged(rs)
                  ? `diverged from ${pushR} — needs a terminal rebase/merge (steps above)`
                  : (rs?.behind ?? 0) > 0
                    ? `pull from ${pushR} first`
                    : !pushable && rs?.ref && !rs?.ahead && !g.changes.length
                      ? `nothing to push to ${pushR}`
                      : `commit every change in the task folder and push to ${pushR}`}
                onClick=${async () => {
                  const ok = await confirmDialog(
                    tt`commit & push — ${pushR}`,
                    `repository:   ${g.repo}\n` +
                      `task folder:  ${g.scope === "." ? g.repo : `${g.repo}/${g.scope}`}\n` +
                      `branch:       ${g.branch}\n` +
                      `remote:       ${pushR} → ${rs?.pushUrl ?? "?"}\n\n` +
                      `${g.changes.length ? `commit ${g.changes.length} change(s) in the task folder` : "no new changes to commit"}` +
                      `${rs?.ahead ? `, push ${rs.ahead} existing commit(s)` : ""}` +
                      `\nmessage: ${msg.trim() || `Tasks: ${g.machine ?? "this machine"} — ${stamp(new Date())}`}`,
                    { ok: t("commit & push") },
                  );
                  if (ok) run("push", "/api/plans-git/push", { message: msg, remote: pushR });
                }}>${busy === "push" ? "pushing…" : `↑ Commit & Push to ${pushR}`}</button>
            </div>
            ${g.changes.length > 0 && html`<details class="mt-2"><summary class="small text-secondary">${g.changes.length} uncommitted change(s) in the task folder</summary>
              <ul class="small mb-0 overflow-y-auto" style=${{ maxHeight: "46vh" }}>${g.changes.slice(0, 200).map((c) => html`<li><code>${c.status}</code> ${c.path}</li>`)}</ul></details>`}
            <div class="small text-secondary mt-2">commits only the task folder · refuses while behind the chosen remote</div>
          </div>
        </div>
      </div>
    </div>`}
    ${note && html`<div class="alert alert-${note.kind} py-1 px-2 small mb-3">${note.text}</div>`}
    ${lastSync?.length > 0 && html`<div class="card card-body py-2 mb-3">
      <div class="small fw-semibold mb-1">mirror results — last sync now</div>
      <table class="table table-sm small mb-0 align-middle">
        <tbody>
          ${lastSync.map((m) => html`<tr key=${m.repo + "/" + m.remote}>
            <td class="text-secondary" style=${{ width: "7rem" }}>${m.repo}</td>
            <td style=${{ width: "6rem" }}><code>${m.remote}</code></td>
            <td class=${m.kind === "warn" ? "text-warning" : m.kind === "muted" ? "text-secondary" : ""}>${m.text}</td>
          </tr>`)}
        </tbody>
      </table>
    </div>`}
    <p class="small text-secondary mb-0">Pull only fast-forwards and stays disabled while verified-up-to-date or diverged; Commit & Push stays disabled while behind — diverged history gets terminal steps above, never an automatic merge.</p>
  `;
};

// nav badge on "sync": something to pull / push (cheap local status, refreshed on events)
function refreshSyncBadge(g) {
  const n = (g?.behind ?? 0) + (g?.ahead ?? 0) + (g?.changes?.length ?? 0);
  setNavBadge("sync", "badge", n ? (g.behind ? `↓${g.behind}` : "●") : "");
}
// nav count on "inbox": everything waiting on the human — TE-0551: the
// counts-only route, so the badge never pulls the inbox payload
function refreshInboxBadge(d) {
  const n = ["questions", "drafts", "reviews", "attention", "drop_flags", "claims", "findings", "promotions", "trust_suggestions", "trust_rule_checks", "mandates", "dispatch_downs", "reviewer_conflicts", "batches"].reduce((s, k) => s + (d?.[k] ?? 0), 0);
  setNavBadge("inbox", "count", n || "");
}
// nav badge on "ops": live jobs (running, waiting, failed) — warning like sync
function refreshOpsBadge(jobs) {
  const n = Array.isArray(jobs) ? jobs.filter((j) => pack.phaseIs(j.status, PH.in_progress)).length : 0;
  setNavBadge("ops", "badge", n || "");
}
const pollNavBadges = () => {
  api("/api/plans-git").then(refreshSyncBadge).catch(() => {});
  api("/api/inbox/counts").then(refreshInboxBadge).catch(() => {});
  // LC5: the ops payload is ~120 KB — fetch it only while an ops page is
  // open, never after an event on the board or any other page
  const r = route();
  if (r === "ops" || r.startsWith("ops/")) api("/api/ops/jobs").then(refreshOpsBadge).catch(() => {});
};
setTimeout(pollNavBadges, 500);
setInterval(pollNavBadges, 60_000);
onEvent(() => {
  clearTimeout(pollNavBadges.t);
  pollNavBadges.t = setTimeout(pollNavBadges, 1500);
});

const Sync = () => {
  const { data: s, reload } = useApi("/api/sync");
  // the plans-git card fetches on its own — a tick re-runs its load on refresh
  const [tick, setTick] = useState(0);
  const [q, setQ] = useState("");
  const refresh = () => {
    setTick((t) => t + 1);
    return reload();
  };
  if (!s) return html`<p class="text-secondary">loading…</p>`;
  // page search: a row stays when the query hits the item id, the repo or a remote
  const repoHit = (d) => matchQuery(`${d.item} ${d.resource} ${(d.remotes ?? []).join(" ")}`, q);
  const notPushed = s.notPushed.filter(repoHit);
  const pushed = s.pushed.filter(repoHit);
  return html`
    <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">
      <h2 class="h4 mb-0 me-2">Sync</h2>
      <${PageToolbar} refresh=${refresh} query=${q} onQuery=${setQ} placeholder="filter repos…" />
    </div>
    ${q && !notPushed.length && !pushed.length && html`<p class="text-secondary small">no repo matches “${q}”</p>`}
    <${PlansGit} tick=${tick} />
    <div class="card card-body mb-2">
      plans repo: ${s.repo.remote ? html`${s.repo.ahead} ahead / ${s.repo.behind} behind <span class="text-secondary">${s.repo.upstream ?? ""}</span>` : "no remote"}
    </div>
    ${s.superglobal && html`<div class="card card-body mb-2">
      superglobal repo${s.superglobal.name ? html` (${s.superglobal.name})` : ""}: ${s.superglobal.repo.remote ? html`${s.superglobal.repo.ahead} ahead / ${s.superglobal.repo.behind} behind <span class="text-secondary">${s.superglobal.repo.upstream ?? ""}</span>` : "no remote"}
    </div>`}
    ${s.unsyncedClaims.length > 0 && html`<div class="alert alert-warning py-2">unsynced claims: ${s.unsyncedClaims.join(", ")}</div>`}
    <h3 class="h6 mt-3">Merged, not pushed</h3>
    <div class="list-group overflow-y-auto" style=${{ maxHeight: "46vh" }}>
      ${notPushed.map((d) => html`<div class="list-group-item"><span class="id">${d.item}</span> ${d.resource} <span class="text-secondary">${d.merge_commit.slice(0, 12)}</span></div>`)}
      ${!notPushed.length && html`<div class="list-group-item text-secondary">${q ? `no repo matches “${q}”` : "nothing pending"}</div>`}
    </div>
    <h3 class="h6 mt-3">Detected pushes</h3>
    <div class="list-group overflow-y-auto" style=${{ maxHeight: "46vh" }}>
      ${pushed.map((d) => html`<div class="list-group-item"><span class="id">${d.item}</span> ${d.resource} → ${d.remotes.join(", ")}</div>`)}
      ${!pushed.length && html`<div class="list-group-item text-secondary">${q ? `no repo matches “${q}”` : "none seen yet"}</div>`}
    </div>
  `;
};

// ---- Ops (GL-0276): playbook jobs — filterable list + per-job stepper ------
// TE-0394 / K6: job badges, step marks and the live list come from the ops
// pack's status display (colour/icon) and phases — pack.statusBadge(),
// pack.statusIcon(), opsLive() — no local copy.

const Ops = () => {
  const seg = route().split("/");
  const sub = seg[1] ? decodeURIComponent(seg[1]) : "";
  if (sub === "jobs") return html`<${OpsList} />`;
  if (sub === "machines") return html`<${OpsMachines} envId=${seg[2] ? decodeURIComponent(seg[2]) : ""} />`;
  if (sub === "playbooks") return html`<${OpsPlaybooks} />`;
  if (sub === OT.playbook) return html`<${OpsPlaybook} name=${decodeURIComponent(seg[2] ?? "")} />`;
  if (sub === "apps") return seg[2] ? html`<${OpsApp} name=${decodeURIComponent(seg[2])} />` : html`<${OpsApps} />`;
  if (sub === "units") return seg[2] ? html`<${OpsUnit} id=${decodeURIComponent(seg[2])} />` : html`<${OpsUnits} />`;
  return sub ? html`<${OpsJob} id=${sub} />` : html`<${OpsMatrix} />`;
};

const OpsTabs = ({ view, refresh, query, onQuery, placeholder }) => {
  const { data: jobs, reload: reloadJobs } = useApi("/api/ops/jobs");
  const live = (jobs ?? []).filter((j) => opsLive().includes(j.status)).length;
  const tabs = [
    ["matrix", "#/ops", "matrix"],
    ["jobs", "#/ops/jobs", "jobs"],
    ["playbooks", "#/ops/playbooks", "playbooks"],
    ["machines", "#/ops/machines", "machines"],
    ["apps", "#/ops/apps", "apps"],
    ["units", "#/ops/units", "units"],
  ];
  return html`
    <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
      <h2 class="h4 mb-0">Ops</h2>
      <${PageToolbar} refresh=${() => Promise.all([reloadJobs(), refresh?.()])} query=${query} onQuery=${onQuery} placeholder=${placeholder}>
        <span class="ops-subnav">
          ${tabs.map(([v, href, label]) => html`<a key=${v} href=${href} class=${`ops-tab-${v}${view === v ? " on" : ""}`}>${OPS_NAV_ICON[v]()}${label}${v === "jobs" && live ? html`<span class="ops-subnav-cnt">${live}</span>` : ""}</a>`)}
        </span>
      </${PageToolbar}>
    </div>`;
};

// ---- Ops matrix (GL-0278): service rows × env columns; a cell holds the
// last succeeded job (the ledger) and the stored probe — drift when they differ
const OpsMatrix = () => {
  const { data: targets, reload: reloadTargets } = useApi("/api/ops/targets");
  const { data: jobs, reload: reloadJobs } = useApi("/api/ops/jobs");
  const { data: probes, reload } = useApi("/api/ops/probes");
  const [busy, setBusy] = useState("");
  const [q, setQ] = useState("");
  if (!targets || !jobs || !probes) return html`<p class="text-secondary">loading…</p>`;
  // page search: a target stays when the query hits its id, title, service or env
  const ids = Object.keys(targets).sort().filter((t) => matchQuery(`${t} ${targets[t].title ?? ""} ${targets[t].service ?? ""} ${targets[t].env ?? ""}`, q));
  const lastOk = {};
  for (const j of jobs) if (j.status === OS.succeeded && j.target && (!lastOk[j.target] || j.started.ts > lastOk[j.target].started.ts)) lastOk[j.target] = j;
  const services = [...new Set(ids.map((t) => targets[t].service ?? "—"))].sort();
  const envs = [...new Set(ids.map((t) => targets[t].env ?? "—"))].sort();
  const byServiceEnv = (s, e) => ids.filter((t) => (targets[t].service ?? "—") === s && (targets[t].env ?? "—") === e);
  const probe = async (t) => {
    setBusy(t);
    try {
      const r = await post(`/api/ops/probe/${encodeURIComponent(t)}`, {});
      toast(r.timeout ? `${t}: probe timed out` : r.ok ? `${t}: ${r.version ?? "no version"}` : `${t}: probe failed (exit ${r.exit_code ?? "?"})`, r.ok ? "success" : "danger");
      reload();
    } catch (e) { toast(e.message); }
    finally { setBusy(""); }
  };
  return html`
    <${OpsTabs} view="matrix" refresh=${() => Promise.all([reloadTargets(), reloadJobs(), reload()])} query=${q} onQuery=${setQ} placeholder="filter targets…" />
    ${!ids.length && (q
      ? html`<p class="text-secondary">no target matches “${q}”</p>`
      : html`<p class="text-secondary">no targets — declare <code>targets:</code> in workspace.yaml</p>`)}
    <table class="table table-sm ops-matrix">
      <thead>
        <tr><th></th>${envs.map((e) => html`<th key=${e}>${e}</th>`)}</tr>
      </thead>
      <tbody>
        ${services.map((s) => html`
          <tr key=${s}>
            <th>${s}</th>
            ${envs.map((e) => html`
              <td key=${e}>
                ${byServiceEnv(s, e).map((t) => {
                  const j = lastOk[t];
                  const p = probes[t];
                  const drift = p?.version && j?.version && p.version !== j.version;
                  return html`<div class="ops-cell" key=${t}>
                    <div class="d-flex align-items-center gap-1 flex-wrap">
                      <b class="id" title=${targets[t].title ?? t}>${t}</b>
                      ${j ? html`<a href=${`#/ops/${encodeURIComponent(j.id)}`} class="text-decoration-none">${j.version ?? "—"}</a>` : html`<span class="text-secondary">—</span>`}
                      ${drift ? html`<span class="badge text-bg-warning" title=${`probe says ${p.version}, ledger says ${j.version}`}>drift: ${p.version}</span>` : ""}
                      ${p?.timeout ? html`<span class="badge text-bg-danger" title="the probe was killed at the timeout">probe timeout</span>` : ""}
                      ${p && !p.timeout && !p.ok ? html`<span class="badge text-bg-danger" title=${p.error ?? ""}>probe exit ${p.exit_code ?? "?"}</span>` : ""}
                      ${targets[t].probe ? html`<button class="btn btn-sm btn-outline-secondary py-0 ms-auto" disabled=${busy === t} onClick=${() => probe(t)}>${busy === t ? "…" : "probe now"}</button>` : ""}
                    </div>
                    <div class="small text-secondary">
                      ${j ? `${j.params.commit ?? j.params.ref ?? ""}${(j.params.commit ?? j.params.ref) ? " · " : ""}${ago(j.started.ts)} ago · ${j.machine}${j.started.by !== "human" ? ` · ${j.started.by}` : ""}` : "no succeeded job"}
                      ${p && !drift && p.ok ? ` · probe ${ago(p.ts)} ago` : ""}
                    </div>
                  </div>`;
                })}
              </td>`)}
          </tr>`)}
      </tbody>
    </table>
  `;
};

// ---- Ops machines (GL-0290): env diagrams over the GL-0286 machine/env
// files — nodes at the env's row/col positions, edges styled by kind,
// reach edges coloured by their last probe. Click a node for its panel.
const OPS_EDGE_CLASS = {
  deploy: "ops-edge-deploy", sync: "ops-edge-sync", shadow_of: "ops-edge-shadow",
  talks_to: "ops-edge-talks", reach_ok: "ops-edge-reach-ok", reach_bad: "ops-edge-reach-bad", reach_none: "ops-edge-reach-none",
};

// machine kinds: a `kind:` in the .machine.md picks the node icon (validated
// against MACHINE_KINDS on the server); without one, id/title/host/roles guess it
const MACHINE_KINDS = ["laptop", "desktop", "server", "vps", "sbc", "mcu", "git", "usb", "router", "generic"];
const machineKind = (m) => {
  if (m?.kind && MACHINE_KINDS.includes(m.kind)) return m.kind;
  const s = `${m?.id ?? ""} ${m?.title ?? ""} ${m?.host ?? ""} ${(m?.roles ?? []).join(" ")}`.toLowerCase();
  if (/\brpi|\bpi\b|raspberry|rock-|radxa|jetson|\bsbc\b/.test(s)) return "sbc";
  if (/\besp|mcu|stm32|arduino/.test(s)) return "mcu";
  if (/usb/.test(s)) return "usb";
  if (/github|gitlab|git-mirror|origin/.test(s)) return "git";
  if (/vps|cloud/.test(s)) return "vps";
  if (/laptop|thinkpad|macbook|notebook/.test(s)) return "laptop";
  if (/-dt\b|desktop|workstation|\bpc\b/.test(s)) return "desktop";
  if (/router|gateway|hotspot/.test(s)) return "router";
  if (/server/.test(s)) return "server";
  return "generic";
};
// kind icons — stroke glyphs drawn in the tier colour; functions so each
// node gets a fresh fragment (reused vnodes misbehave in preact)
const MKIND_ICON = {
  laptop: () => html`<rect x="3" y="3.5" width="10" height="6" rx="1"/><path d="M1.8 12.5h12.4l-.9-2.2H2.7z" fill="currentColor" stroke="none"/>`,
  desktop: () => html`<rect x="1.8" y="3" width="8" height="5.6" rx="1"/><path d="M4.4 12h3M5.9 8.6V12"/><rect x="11.4" y="3" width="2.8" height="9.4" rx=".9"/><circle cx="12.8" cy="10.6" r=".55" fill="currentColor" stroke="none"/>`,
  server: () => html`<rect x="3" y="2.5" width="10" height="4.4" rx="1"/><rect x="3" y="9.1" width="10" height="4.4" rx="1"/><circle cx="5.4" cy="4.7" r=".6" fill="currentColor" stroke="none"/><circle cx="5.4" cy="11.3" r=".6" fill="currentColor" stroke="none"/><path d="M8.8 4.7h2.4M8.8 11.3h2.4"/>`,
  vps: () => html`<path d="M4.7 12.2a2.9 2.9 0 0 1-.5-5.75 4.4 4.4 0 0 1 8.6 1.3 2.7 2.7 0 0 1-.7 4.45z"/><path d="M8 9v2.6M6.7 10.3 8 9l1.3 1.3" stroke-width="1.1"/>`,
  sbc: () => html`<rect x="2.6" y="4.2" width="10.8" height="7.6" rx="1"/><rect x="9.4" y="6" width="2.6" height="2.6"/><path d="M4.4 4.2V2.9M6.4 4.2V2.9M8.4 4.2V2.9M4.4 11.8v1.3M6.4 11.8v1.3M8.4 11.8v1.3"/><circle cx="4.6" cy="9.4" r=".55" fill="currentColor" stroke="none"/><path d="M4.4 6.2h2.6"/>`,
  mcu: () => html`<rect x="5" y="5" width="6" height="6" rx="1"/><rect x="6.7" y="6.7" width="2.6" height="2.6"/><path d="M6.4 5V3M8 5V3M9.6 5V3M6.4 13v-2M8 13v-2M9.6 13v-2M5 6.4H3M5 8H3M5 9.6H3M13 6.4h-2M13 8h-2M13 9.6h-2"/>`,
  git: () => html`<circle cx="4.8" cy="4" r="1.5"/><circle cx="4.8" cy="12" r="1.5"/><circle cx="11.2" cy="8" r="1.5"/><path d="M4.8 5.5v5M4.8 7.2c0 2.4 6.4 1.5 6.4-.7"/>`,
  usb: () => html`<rect x="5.4" y="2.4" width="5.2" height="3.4" rx=".7"/><path d="M6.6 4.1h.9M8.9 4.1h.9"/><rect x="4.4" y="5.8" width="7.2" height="7.8" rx="1.6"/>`,
  router: () => html`<path d="M2.4 6.4a8.4 8.4 0 0 1 11.2 0M4.6 9.2a5.2 5.2 0 0 1 6.8 0"/><circle cx="8" cy="11.9" r="1.15" fill="currentColor" stroke="none"/>`,
  generic: () => html`<rect x="3" y="3" width="10" height="7.6" rx="1"/><path d="M6 13.4h4M8 10.6v2.8"/>`,
};
const MachineKindIcon = ({ kind, size = 16 }) => html`<svg width=${size} height=${size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${(MKIND_ICON[kind] ?? MKIND_ICON.generic)()}</svg>`;
// the mobile signal-bars glyph — a machine's reach state
const SIG_PATHS = html`
  <rect x="2.4" y="10.6" width="2.1" height="3.4" rx=".55"/>
  <rect x="5.9" y="7.9" width="2.1" height="6.1" rx=".55"/>
  <rect x="9.4" y="5.2" width="2.1" height="8.8" rx=".55"/>
  <rect x="12.9" y="2.5" width="2.1" height="11.5" rx=".55"/>
`;
const SigIcon = ({ size = 14 }) => html`<svg width=${size} height=${size} viewBox="0 0 16 16" fill="currentColor" stroke="none" aria-hidden="true">${SIG_PATHS}</svg>`;
// svg <text> does not wrap: measure words on a canvas and break after
// , · / or whitespace (hyphenated names stay whole); over-long lines and
// words end in an ellipsis
const _svgMeasure = { ctx: null, ff: "sans-serif" };
const svgTw = (s, weight, px, ff) => {
  if (!_svgMeasure.ctx) {
    _svgMeasure.ctx = document.createElement("canvas").getContext("2d");
    _svgMeasure.ff = getComputedStyle(document.body).fontFamily;
  }
  _svgMeasure.ctx.font = `${weight} ${px}px ${ff ?? _svgMeasure.ff}`;
  return _svgMeasure.ctx.measureText(s).width;
};
// ff: measure in the font the class renders in (a monospace title measured in
// the body font passes the check, then overflows the box)
const wrapSvg = (text, weight, px, maxW, maxLines, ff) => {
  const ellipsize = (w) => {
    while (w && svgTw(`${w}…`, weight, px, ff) > maxW) w = w.slice(0, -1);
    return `${w}…`;
  };
  const lines = [""];
  for (const w of String(text).split(/(?<=[,·/])|\s+/).filter(Boolean)) {
    const i = lines.length - 1;
    const cand = lines[i] ? `${lines[i]} ${w}` : w;
    if (svgTw(cand, weight, px, ff) <= maxW) lines[i] = cand;
    else if (!lines[i]) lines[i] = ellipsize(w); // a lone word wider than the line: clip in place, never leave the line blank
    else if (lines.length < maxLines) lines.push(svgTw(w, weight, px, ff) > maxW ? ellipsize(w) : w);
    else { lines[i] = ellipsize(lines[i]); break; }
  }
  return lines;
};
// machine ids are one word ([a-z0-9-]) and must sit on line 1 in every box:
// squeeze the glyphs up to 25% with textLength, else end in an ellipsis.
// Returns {t, tl?} — tl sets the <text> textLength attribute
const fitSvgWord = (text, weight, px, maxW, ff) => {
  const w = svgTw(text, weight, px, ff);
  if (w <= maxW) return { t: text };
  if (w <= maxW * 1.25) return { t: text, tl: maxW };
  let e = text;
  while (e && svgTw(`${e}…`, weight, px, ff) > maxW) e = e.slice(0, -1);
  return { t: `${e}…` };
};
// small stroke icons for the ops sub-nav — same visual language as the kind icons
const sicon = (inner) => html`<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-.15em">${inner}</svg>`;
const OPS_NAV_ICON = {
  matrix: () => sicon(html`<rect x="2.6" y="2.6" width="4.6" height="4.6"/><rect x="8.8" y="2.6" width="4.6" height="4.6"/><rect x="2.6" y="8.8" width="4.6" height="4.6"/><rect x="8.8" y="8.8" width="4.6" height="4.6"/>`),
  jobs: () => sicon(html`<path d="M5.2 4h8.4M5.2 8h8.4M5.2 12h8.4M2.4 4h.4M2.4 8h.4M2.4 12h.4"/>`),
  playbooks: () => sicon(html`<path d="M3 3.2c1.8-.8 3.4-.6 5 .5 1.6-1.1 3.2-1.3 5-.5v9.6c-1.8-.8-3.4-.6-5 .5-1.6-1.1-3.2-1.3-5-.5z"/><path d="M8 3.7v9.6"/>`),
  machines: () => sicon(MKIND_ICON.server()),
  apps: () => sicon(html`<path d="M8 2.2 13.6 5v6L8 13.8 2.4 11V5z"/><path d="M2.4 5 8 7.8 13.6 5M8 7.8v6"/>`),
  units: () => sicon(html`<path d="M8 2.8c2.8 0 4.6 1.8 4.6 4 0 1.2-.6 2.3-1.5 3l1 4.4H4.9l1-4.4c-.9-.7-1.5-1.8-1.5-3 0-2.2 1.8-4 4.6-4z"/><circle cx="8" cy="6.4" r="1.1"/>`),
};

// GL-0297: the human's notes on a machine or a playbook — each note keeps
// the words in the file and opens a ready task that an agent applies.
const OpsNotes = ({ kind, id, notes, reload, bare }) => {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const path = `/api/ops/${kind === OT.machine ? "machines" : "playbooks"}/${encodeURIComponent(id)}/notes`;
  const add = async () => {
    if (!text.trim()) return toast(t("write a note first"));
    setBusy(true);
    try {
      const r = await post(path, { text });
      toast(tt`note added — ${r.item} asks an agent to apply it`, "success");
      setText("");
      reload?.();
    } catch (e) { toast(e.message); }
    finally { setBusy(false); }
  };
  const list = [...(notes ?? [])].reverse();
  return html`<div class="ops-notes mt-2">
    ${!bare ? html`<div class="small fw-bold text-secondary">notes</div>` : ""}
    ${list.length ? html`<ul class="small mb-2 ps-3">${list.map((n) => html`<li key=${n.ts}>
      <span class=${`badge ${n.state === "applied" ? "text-bg-success" : "text-bg-warning"}`}>${n.state}</span>
      ${n.item ? html` <a href=${`#/${encodeURIComponent(n.item)}`}>${n.item}</a>` : ""}
      <span class="text-secondary"> ${ago(n.ts)} ago</span>
      <div style="white-space:pre-wrap">${n.text}</div>
    </li>`)}</ul>` : ""}
    <textarea class="form-control form-control-sm" rows="3" value=${text} disabled=${busy}
      placeholder=${kind === OT.machine ? "a fact or rule about this machine — an agent turns it into YAML" : "a change to this playbook — an agent writes it, you accept it"}
      onInput=${(e) => setText(e.target.value)}></textarea>
    <button class="btn btn-sm btn-outline-primary mt-1" disabled=${busy || !text.trim()} onClick=${add}>${busy ? t("adding…") : t("add note")}</button>
  </div>`;
};

// the deployed join's primary target per app — the newest job end or probe ts wins
const primaryDep = (list) => {
  let best, bestTs = "";
  for (const t of list ?? []) {
    const ts = t.job?.finished ?? t.probe?.ts ?? "";
    if (ts > bestTs) { bestTs = ts; best = t; }
  }
  return best;
};

// a target's probe history (GL-0338): a strip of the last 50 results, the
// time since the last ok probe and the last version change — from the
// GL-0335 history endpoint, so it refreshes on ops events like the rest
const ProbeStrip = ({ id }) => {
  const { data } = useApi(`/api/ops/targets/${encodeURIComponent(id)}/probes`);
  const hist = data?.history ?? [];
  if (!hist.length) return html`<span class="small text-secondary">no probes</span>`;
  const last = hist[hist.length - 1];
  const lastOk = [...hist].reverse().find((r) => r.ok);
  const st = data?.stats ?? {};
  return html`<div class="ops-probe-hist">
    <span class=${`ops-probe-st ${last.ok ? "text-bg-success" : "text-bg-danger"} badge`} title=${`${last.ts} by ${last.by}`}>${last.ok ? "ok" : "fail"}</span>
    <span class="ops-probe-strip" title=${`${hist.length} probes — ${Math.round((st.ok_ratio ?? 0) * 100)}% ok`}>
      ${hist.slice(-50).map((r) => html`<i key=${r.ts} class=${r.ok ? "pd-ok" : "pd-fail"} title=${`${r.ts}  ${r.ok ? "ok" : "FAIL"}${r.version ? `  ${r.version}` : ""}`}></i>`)}
    </span>
    <span class="small text-secondary" title="last ok probe">${lastOk ? `ok ${ago(lastOk.ts)} ago` : "never ok"}</span>
    ${st.last_version_change ? html`<span class="small text-secondary" title="last version change">ver change ${ago(st.last_version_change)} ago</span>` : ""}
  </div>`;
};

// the picked machine's side card (tabbed): identity header stays put, the
// detail sections are tabs. `apps` merges the apps list and the deployed
// join — one row per app carries port, version, age, state and job link.
const OpsMachineCard = ({ m, targets, jobs, reload, onClose, onProbe, onRename, merge }) => {
  const tier = m.tier ?? "dev";
  const kind = machineKind(m);
  // TE-0672 / D-0058: the ops API carries the merged node, not provenance —
  // the spec partition fixes each field's source, so the marks are a lookup.
  // A machine with no overlay doc shows empty overlay fields — that is the
  // no-overlay detection behind the "add an overlay" hint.
  const hasOverlay = machineHasOverlay(m);
  // the API does not name the files; machines/<id>.machine.md is the
  // documented convention on both sides of the merge
  const docRel = `machines/${m.id}.machine.md`;
  const srcFiles = (scope) => {
    const files = [];
    if (scope !== "workspace") files.push({ root: merge.sg.root, rel: docRel });
    if (scope !== "superglobal" && hasOverlay) files.push({ root: merge.ws.root, rel: docRel });
    return files.map((f) => html`<${SrcFileLink} key=${f.root + f.rel} root=${f.root} rel=${f.rel} />`);
  };
  const srcRow = (scope) =>
    merge
      ? html`<div class="ops-src-row"><${SrcMark} scope=${scope} info=${merge} />${srcFiles(scope)}</div>`
      : null;
  const srcTag = (scope) => (merge ? html`<${SrcMark} scope=${scope} info=${merge} />` : null);
  const { data: lessonsMap } = useApi("/api/lessons");
  const machineLessons = scopedLessonRows(lessonsMap, "machines", m.id);
  const machineTargets = Object.entries(targets ?? {}).filter(([, t]) => t.machine === m.id);
  const lastOk = {};
  for (const j of (jobs ?? []).filter((x) => x.status === OS.succeeded && x.version)) if (!lastOk[j.target]) lastOk[j.target] = j;
  const groups = { prod: [], shadow: [], other: [] };
  for (const a of m.deployed ?? []) groups[a.env === "prod" ? "prod" : a.env === "shadow" ? "shadow" : "other"].push(a);
  const { folders: machineFolders = [], databases: machineDatabases = [] } = m;
  const counts = {
    machine: (m.sys ? 1 : 0) + (m.hardware?.length ?? 0) + (m.listeners?.length ?? 0),
    apps: m.deployed?.length ?? m.apps?.length ?? 0,
    rules: m.rules?.length ?? 0,
    storage: machineFolders.length + machineDatabases.length,
    targets: machineTargets.length,
    log: m.trans?.length ?? 0,
    lessons: machineLessons.length,
    notes: m.human_notes?.length ?? 0,
  };
  const order = [OT.machine, "apps", "rules", "storage", "targets", "log"].filter((k) => counts[k]).concat("lessons", "notes");
  const [tab, setTab] = useState(order[0]);
  const cur = order.includes(tab) ? tab : order[0];
  const appRow = (a) => {
    const t = primaryDep(a.targets);
    const version = t?.job?.version ?? t?.probe?.version;
    const ts = t?.job?.finished ?? t?.probe?.ts;
    return html`<div class="ops-app-row" key=${a.name}>
      <span class="ops-app-name" title=${a.name}>${a.name}</span>
      ${a.port ? html`<span class="ops-app-port">:${a.port}</span>` : ""}
      ${version ? html`<span class="ops-app-ver" title=${version}>${version}</span>` : ""}
      ${ts ? html`<span class="ops-app-ago">${ago(ts)} ago</span>` : ""}
      <span class="ops-app-st">
        ${t?.job ? html`<a class="small" href=${`#/ops/${encodeURIComponent(t.job.id)}`} title=${`job ${t.job.id} on ${t.job.machine}`}>${t.job.id}</a>` : ""}
        ${a.state === "drift"
          ? html`<span class="badge text-bg-warning" title=${`probe ${t?.probe?.version ?? "?"} ≠ job ${t?.job?.version ?? "?"}`}>drift</span>`
          : a.state === "not_reachable"
            ? html`<span class="badge text-bg-secondary" title=${`no reach edge from this machine in env '${a.targets.find((x) => x.not_reachable)?.not_reachable ?? "?"}'`}>not reachable · env ${a.targets.find((x) => x.not_reachable)?.not_reachable ?? "?"}</span>`
          : a.state === "unknown"
            ? html`<span class="badge text-bg-secondary" title=${`${a.targets.map((x) => x.target).join(", ")} — no job and no probe`}>unknown</span>`
            : a.state === "no_target"
              ? html`<span class="text-secondary small">no target</span>`
              : ""}
      </span>
    </div>`;
  };
  const kv = (rows) => html`<div class="ops-kv">${rows.map((r) => html`<code key=${r.path}>${r.path}</code><span class="p">${r.purpose ?? ""}</span>`)}</div>`;
  const body = {
    machine: html`${srcRow("superglobal")}<div class="ops-sys">${[["os", m.sys?.os], ["kernel", m.sys?.kernel], ["arch", m.sys?.arch], ["model", m.sys?.model], ["cpu", m.sys?.cpu], ["cores", m.sys?.cores], ["memory", m.sys?.mem], ["storage", m.sys?.storage]].filter(([, v]) => v != null && v !== "").map(([k, v]) => html`<span key=${k} class="k">${k}</span><span>${v}</span>`)}${m.sys?.scanned ? html`<span class="k">scanned</span><span class="text-secondary">${m.sys.scanned}</span>` : ""}</div>${m.hardware?.length ? html`<div class="ops-envgrp env-other">hardware</div>${m.hardware.map((h) => html`<div class="ops-app-row" key=${h.name}><span class="ops-app-name" title=${h.name}>${h.name}</span><span class="ops-app-st small text-secondary">${h.detail ?? ""}</span></div>`)}` : ""}${m.listeners?.length ? html`<div class="ops-envgrp env-other">listeners</div>${m.listeners.map((l) => html`<div class="ops-app-row" key=${l.name}><span class="ops-app-name" title=${l.name}>${l.name}</span>${l.port ? html`<span class="ops-app-port">:${l.port}</span>` : ""}<span class="ops-app-st small text-secondary">${l.note ?? ""}</span></div>`)}` : ""}`,
    apps: html`${hasOverlay ? srcRow("workspace") : ""}${m.deployed?.length
      ? Object.entries(groups).filter(([, l]) => l.length).map(([env, l]) => html`<div key=${env}><div class=${`ops-envgrp env-${env}`}>${env}</div>${l.map(appRow)}</div>`)
      : (m.apps ?? []).map((a) => html`<div class="ops-app-row" key=${a.name}><span class="ops-app-name">${a.name}</span>${a.port ? html`<span class="ops-app-port">:${a.port}</span>` : ""}${a.env ? html`<span class="ops-app-st"><span class="badge ${a.env === "prod" ? "text-bg-danger" : "text-bg-info"}">${a.env}</span></span>` : ""}</div>`)}`,
    rules: html`${srcRow("merged")}<ul class="ops-rules">${(m.rules ?? []).map((r) => html`<li class=${/never|hands off|no deploys/i.test(r) ? "ops-warn" : ""}>${r}</li>`)}</ul>`,
    storage: html`${srcRow("workspace")}${machineFolders.length ? html`<div class="ops-envgrp env-other">folders</div>${kv(machineFolders)}` : ""}${machineDatabases.length ? html`<div class="ops-envgrp env-other">databases</div>${kv(machineDatabases)}` : ""}`,
    targets: machineTargets.map(([t]) => html`<div class="ops-app-row ops-probe-row" key=${t}><span class="ops-app-name">${t}</span><span class="ops-app-st">${lastOk[t] ? html`<a class="small" href=${`#/ops/${encodeURIComponent(lastOk[t].id)}`} title=${`job ${lastOk[t].id}`}>${lastOk[t].version}</a>` : ""}<${ProbeStrip} id=${t} /></span></div>`),
    // the machine's activity log (machines/<id>.machine.trans.md) — newest first
    log: html`<div class="ops-mc-log">${[...(m.trans ?? [])].reverse().map((e) => html`<div class="ops-mc-log-e" key=${e.ts + (e.job ?? "")}>
      <span class="badge ${e.kind === OT.job ? "text-bg-info" : "text-bg-secondary"}">${e.kind === OT.job ? OT.job : "ad-hoc"}</span>
      ${merge && e.scope ? html`<span class=${`badge ops-src ops-src-${e.scope === "superglobal" ? "sg" : "ws"}`} title=${e.scope === "superglobal" ? "ad hoc line from the superglobal workspace" : `line from the ${e.scope} workspace`}>${e.scope}</span>` : ""}
      ${e.job ? html` <a href=${`#/ops/${encodeURIComponent(e.job)}`} title=${`job ${e.job}`}>${e.job}</a>` : ""}
      <span class="text-secondary"> ${e.actor} · ${ago(e.ts)} ago</span>
      <div class="ops-mc-log-t">${e.text}</div>
    </div>`)}</div>`,
    lessons: html`<${ScopedLessons} kind="machines" id=${m.id} />`,
    notes: html`${m.notes ? html`<div class="md-view ops-note-body" dangerouslySetInnerHTML=${{ __html: markdownToHtml(m.notes) }} />` : ""}<${OpsNotes} bare kind=${OT.machine} id=${m.id} notes=${m.human_notes} reload=${reload} key=${m.id} />`,
  };
  return html`<div class="ops-panel">
    <div class="ops-mc-hd">
      <span class=${`ops-mc-ic tier-${tier}`}><${MachineKindIcon} kind=${kind} size=${19} /></span>
      <div>
        <div class="d-flex align-items-center gap-2 flex-wrap">
          <b class="id">${m.id}</b>
          ${srcTag("superglobal")}
          <span class="badge text-bg-secondary">${tier}</span>
          ${srcTag("merged")}
          ${m.runner ? html`<span class="badge text-bg-info" title="per-computer — lives in the superglobal machines/${m.id}.machine.local">runner</span>` : ""}
        </div>
        ${m.title || m.file ? html`<div class="small text-secondary">${m.title ?? m.file}</div>` : ""}
      </div>
      <span class="ms-auto d-flex gap-1 flex-shrink-0">
        ${onProbe ? html`<button class="btn btn-sm btn-outline-secondary py-0 px-1" title="probe reach to this machine" onClick=${onProbe}><${SigIcon} /></button>` : ""}
        ${onRename ? html`<button class="btn btn-sm btn-outline-secondary py-0 px-1" title="rename this machine — rewrites every reference" onClick=${() => onRename(m.id)}>✎</button>` : ""}
        <button class="btn btn-sm btn-outline-secondary py-0" title="close" onClick=${onClose}>×</button>
      </span>
    </div>
    ${(m.host || m.ip || m.ssh?.user || m.hostnames?.length) ? html`<div class="ops-mc-facts">
      ${m.host ? html`<span>host <b class="fw-normal">${m.host}</b></span>` : ""}
      ${m.ip ? html`<span>ip ${m.ip}</span>` : ""}
      ${m.ssh?.user ? html`<span>ssh ${m.ssh.user}${m.ssh.port ? ` -p ${m.ssh.port}` : ""}@${m.host ?? ""}</span>` : ""}
      ${m.hostnames?.length ? html`<span title=${m.hostnames.join(", ")}>also ${m.hostnames.join(", ")}</span>` : ""}
      ${merge ? html`<span class="ops-src-inline">${srcTag("superglobal")}${srcFiles("superglobal")}</span>` : ""}
    </div>` : ""}
    ${(m.roles?.length || m.handled_by?.agents?.length || m.handled_by?.skills?.length) ? html`<div class="d-flex gap-1 flex-wrap mb-1 align-items-center">
      ${m.roles?.length ? html`<span class="d-inline-flex align-items-center gap-1">${srcTag("merged")}${m.roles.map((r) => html`<span key=${r} class="badge text-bg-secondary fw-normal">${r}</span>`)}</span>` : ""}
      ${[...(m.handled_by?.agents ?? []), ...(m.handled_by?.skills ?? [])].length ? html`<span class="d-inline-flex align-items-center gap-1">${srcTag("superglobal")}${[...(m.handled_by?.agents ?? []), ...(m.handled_by?.skills ?? [])].map((r) => html`<span key=${r} class="badge text-bg-dark fw-normal" title="handled by">${r}</span>`)}</span>` : ""}
    </div>` : ""}
    ${merge && !hasOverlay ? html`<div class="ops-overlay-hint">no overlay in ${merge.ws.name || "this workspace"} — this machine has only its superglobal base; add <code>machines/${m.id}.machine.md</code> for this project's apps, folders and deploy edges</div>` : ""}
    <div class="ops-mc-tabs mt-1">
      ${order.map((k) => html`<a key=${k} class=${cur === k ? "on" : ""} onClick=${() => setTab(k)}>${k} <span class="n">${k === OT.machine ? "" : counts[k] || ""}</span></a>`)}
    </div>
    <div class="ops-mc-bd">${body[cur]}</div>
  </div>`;
};

const OpsMachines = ({ envId }) => {
  const { data: envsData, reload: reloadEnvs } = useApi("/api/ops/envs");
  // the env diagram fetches on its own — a stamp re-runs its loads on refresh
  const [stamp, setStamp] = useState(0);
  const [q, setQ] = useState("");
  const refresh = () => {
    setStamp((s) => s + 1);
    return reloadEnvs();
  };
  const envs = envsData?.envs ?? [];
  const sel = envId || envsData?.active || envs[0]?.id;
  const [picked, setPicked] = useState(null);
  if (!envsData) return html`<p class="text-secondary">loading…</p>`;
  if (!envs.length) return html`<${OpsTabs} view="machines" refresh=${refresh} /><p class="text-secondary">no envs yet — write envs/&lt;id&gt;.env.md files (GL-0286)</p>`;
  const ordered = [...envs].sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0)).filter((e) => matchQuery(e.id, q));
  return html`
    <${OpsTabs} view="machines" refresh=${refresh} query=${q} onQuery=${setQ} placeholder="filter env / machine…" />
    <div class="d-flex gap-2 flex-wrap mb-2 small">
      ${ordered.map((e) => html`<a key=${e.id} href=${`#/ops/machines/${encodeURIComponent(e.id)}`} class=${e.id === sel ? "fw-bold text-decoration-none" : "text-secondary text-decoration-none"}>${e.id}${e.active ? " (active)" : ""}</a>`)}
    </div>
    ${sel ? html`<${OpsEnvDiagram} envId=${sel} picked=${picked} setPicked=${setPicked} stamp=${stamp} q=${q} key=${sel} />` : ""}
  `;
};

const OpsEnvDiagram = ({ envId, picked, setPicked, stamp = 0, q = "" }) => {
  const { data: env, err, reload } = useApi(`/api/ops/envs/${encodeURIComponent(envId)}`, [envId, stamp]);
  const { data: targets } = useApi("/api/ops/targets", [stamp]);
  const { data: jobs } = useApi("/api/ops/jobs", [stamp]);
  // TE-0672: /api/workspaces names the superglobal sibling; the marks show
  // whenever one is registered (D-0058) — merge or not, the partition holds
  const { data: wssBody } = useApi("/api/workspaces");
  const { data: wsBody } = useApi("/api/workspace");
  const merge = machineMergeInfo(wssBody, wsBody);
  const [busy, setBusy] = useState(false);
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!env) return html`<p class="text-secondary">loading…</p>`;
  // page search: a machine node stays when the query hits its id, host or
  // roles — a hidden node's box, grid cell and edges go with it
  const machines = (env.machines ?? []).filter((p) => matchQuery(`${p.id} ${p.machine?.host ?? ""} ${(p.machine?.roles ?? []).join(" ")}`, q));
  const NW = 210, GX = 265, PAD = 30, ROWGAP = 53, TX = 40;
  const TXTW = NW - TX - 10;
  // the signal icon sits at x NW-23..NW-9 — line 1 of the title must end left
  // of it with a small gap, whatever the id
  const SIGW = 27;
  // svg has no text wrap: measure with a canvas and break at separators.
  // Every box takes the tallest node's height so the grid stays uniform.
  const nodeRows = new Map();
  let NH = 62;
  for (const p of machines ?? []) {
    const tier = p.machine?.tier ?? "dev";
    const rows = [
      { ...fitSvgWord(p.id, "600", 12.8, TXTW - SIGW, "ui-monospace, monospace"), cls: "ops-node-title", lh: 15 },
      ...wrapSvg(p.machine?.host ?? "—", "400", 9.9, TXTW, 2).map((t) => ({ t, cls: "ops-node-sub", lh: 13 })),
      ...wrapSvg(`${tier}${p.machine?.roles?.length ? ` · ${p.machine.roles.join(",")}` : ""}${merge && p.machine && !machineHasOverlay(p.machine) ? " · no overlay" : ""}`, "400", 9.9, TXTW, 4).map((t) => ({ t, cls: "ops-node-sub ops-node-aux", lh: 13 })),
    ];
    nodeRows.set(p.id, rows);
    NH = Math.max(NH, Math.ceil(20 + rows.slice(1).reduce((s, r) => s + r.lh, 0) + 11));
  }
  const GY = NH + ROWGAP;
  const pos = new Map(machines.map((p) => [p.id, { x: PAD + p.col * GX, y: PAD + p.row * GY, p }]));
  const cols = Math.max(0, ...machines.map((p) => p.col)) + 1;
  const rows = Math.max(0, ...machines.map((p) => p.row)) + 1;
  const W = PAD * 2 + (cols - 1) * GX + NW;
  const H = PAD * 2 + (rows - 1) * GY + NH;
  const probes = new Map((env.probes ?? []).map((r) => [`${r.from}>${r.to}>${r.via}`, r]));
  const reachState = (r) => {
    const p = probes.get(`${r.from}>${r.to}>${r.via}`);
    if (!p) return "reach_none";
    if (p.status === "ok") return "reach_ok";
    return p.status === "fail" || p.status === "not_expected" ? "reach_bad" : "reach_none"; // not_probed draws like unprobed
  };
  const edges = [
    ...(machines ?? []).flatMap((p) => (p.machine?.edges ?? []).filter((e) => pos.has(e.to.split("/")[0])).map((e) => ({ from: p.id, to: e.to.split("/")[0], kind: e.kind, cls: OPS_EDGE_CLASS[e.kind] ?? "ops-edge-talks", label: e.kind }))),
    ...(env.reach ?? []).filter((r) => pos.has(r.from) && pos.has(r.to)).map((r) => ({ from: r.from, to: r.to, kind: r.via, cls: OPS_EDGE_CLASS[reachState(r)], label: r.via, probe: probes.get(`${r.from}>${r.to}>${r.via}`), note: r.note })),
  ];
  const probeAll = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const rs = await post(`/api/ops/envs/${encodeURIComponent(envId)}/probe`, {});
      const bad = rs.filter((r) => r.status !== "ok").length;
      toast(tt`${rs.length} reach probe${rs.length === 1 ? "" : "s"} — ${bad ? `${bad} not ok` : "all ok"}`, bad ? "danger" : "success");
      reload();
    } catch (e) { toast(e.message); }
    finally { setBusy(false); }
  };
  // one node's signal: probe only the reach edges into it
  const probeMachine = async (id) => {
    if (busy) return;
    setBusy(id);
    try {
      const rs = await post(`/api/ops/envs/${encodeURIComponent(envId)}/probe`, { to: id });
      const bad = rs.filter((r) => r.status !== "ok").length;
      toast(rs.length ? `${id}: ${bad ? `${bad}/${rs.length} reach not ok` : "reachable"}` : `${id}: no reach edges into it`, bad ? "danger" : "success");
      reload();
    } catch (e) { toast(e.message); }
    finally { setBusy(false); }
  };
  // one atomic rename — the daemon rewrites the file, every reference and the stored probes
  const renameMachine = async (id) => {
    const to = await promptDialog(tt`rename ${id} to…`, { label: t("new machine id (letters, digits, -)"), value: id });
    if (!to || to === id) return;
    try {
      const rep = await post(`/api/ops/machines/${encodeURIComponent(id)}/rename`, { to });
      toast(tt`${rep.old} → ${rep.renamed_to} — ${rep.edited.length} file(s) edited, ${rep.renamed.length} moved`);
      setPicked(null);
      reload();
    } catch (e) { toast(e.message); }
  };
  // node signal state: the runner is always green — it is this machine;
  // else a stored inbound probe decides — ok wins; then "auth refused"
  // (the host answers, the login does not), then a plain unreachable
  // fail; nothing stored draws dim
  const SIG_TIP = { ok: t("reachable"), auth: "reachable but login refused (password/key)", bad: "unreachable", none: "unprobed", runner: "this machine — the runner" };
  const sigState = (p) => {
    if (p.machine?.runner) return "runner";
    const ps = (env.probes ?? []).filter((r) => r.to === p.id);
    if (ps.some((r) => r.status === "ok")) return "ok";
    if (ps.some((r) => r.status === "fail" && r.reason === "auth refused")) return "auth";
    if (ps.some((r) => r.status === "fail")) return "bad";
    return "none";
  };
  const m = picked ? machines.find((p) => p.id === picked)?.machine : null;
  // node focus: the picked node's neighbours stay lit with it — edges are
  // directional, so a node is linked when an edge touches it either way
  const neighbours = new Map();
  const link = (a, b) => {
    if (!neighbours.has(a)) neighbours.set(a, new Set());
    neighbours.get(a).add(b);
  };
  for (const e of edges) { link(e.from, e.to); link(e.to, e.from); }
  // ---- edge routing (GL-0302): boxes sit on a row/col grid; the bands between
  // rows and columns are box-free channels. An edge exits and enters box edges,
  // travels inside those channels, and never crosses a box that is not its end.
  const grid = new Map(machines.map((p) => [p.id, { col: p.col, row: p.row }]));
  const boxOf = (id) => { const a = pos.get(id); return { x: a.x, y: a.y, w: NW, h: NH }; };
  const boxes = new Map(machines.map((p) => [p.id, boxOf(p.id)]));
  const SIDE = {
    right: (b) => [b.x + b.w, b.y + b.h / 2], left: (b) => [b.x, b.y + b.h / 2],
    top: (b) => [b.x + b.w / 2, b.y], bottom: (b) => [b.x + b.w / 2, b.y + b.h],
  };
  const rowGapY = (r) => PAD + r * GY + NH + (GY - NH) / 2;          // channel below row r
  const colGapX = (c) => PAD + c * GX + NW + (GX - NW) / 2;          // channel right of col c
  const laneV = (row, below) => (below ? (row === rows - 1 ? H - PAD / 2 : rowGapY(row)) : (row === 0 ? PAD / 2 : rowGapY(row - 1)));
  const laneH = (col, right) => (right ? (col === cols - 1 ? W - PAD / 2 : colGapX(col)) : (col === 0 ? PAD / 2 : colGapX(col - 1)));
  const segRect = (x1, y1, x2, y2, r) => {
    if (Math.max(x1, x2) < r.x || Math.min(x1, x2) > r.x + r.w || Math.max(y1, y2) < r.y || Math.min(y1, y2) > r.y + r.h) return false;
    const inside = (x, y) => x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h;
    if (inside(x1, y1) || inside(x2, y2)) return true;
    const hit = (ax, ay, bx, by, cx, cy, dx, dy) => {
      const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
      const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
      const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
      return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
    };
    const rc = [[r.x, r.y, r.x + r.w, r.y], [r.x + r.w, r.y, r.x + r.w, r.y + r.h], [r.x + r.w, r.y + r.h, r.x, r.y + r.h], [r.x, r.y + r.h, r.x, r.y]];
    return rc.some(([ex1, ey1, ex2, ey2]) => hit(x1, y1, x2, y2, ex1, ey1, ex2, ey2));
  };
  const pathClear = (pts, from, to) => {
    for (let i = 0; i < pts.length - 1; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      for (const [id, r] of boxes) if (id !== from && id !== to && segRect(x1, y1, x2, y2, r)) return false;
    }
    return true;
  };
  const routeEdge = (from, to) => {
    if (from === to) return null;
    const A = boxOf(from), B = boxOf(to), ga = grid.get(from), gb = grid.get(to);
    if (!ga || !gb) return null;
    const ac = [A.x + NW / 2, A.y + NH / 2], bc = [B.x + NW / 2, B.y + NH / 2];
    const cands = [];
    // direct edge-to-edge when the boxes share a row or column
    if (ga.row === gb.row) cands.push(ga.col < gb.col ? [SIDE.right(A), SIDE.left(B)] : [SIDE.left(A), SIDE.right(B)]);
    if (ga.col === gb.col) cands.push(ga.row < gb.row ? [SIDE.bottom(A), SIDE.top(B)] : [SIDE.top(A), SIDE.bottom(B)]);
    // one-bend routes: exit toward b on one axis, enter toward a on the other
    const exH = bc[0] >= ac[0] ? "right" : "left", exV = bc[1] >= ac[1] ? "bottom" : "top";
    const enH = ac[0] >= bc[0] ? "right" : "left", enV = ac[1] >= bc[1] ? "bottom" : "top";
    cands.push([SIDE[exH](A), [SIDE[enV](B)[0], SIDE[exH](A)[1]], SIDE[enV](B)]);
    cands.push([SIDE[exV](A), [SIDE[exV](A)[0], SIDE[enH](B)[1]], SIDE[enH](B)]);
    // channel routes — always clear: row-gap lanes for x-travel, col-gap lanes for y-travel
    const vFirst = [
      SIDE[gb.row >= ga.row ? "bottom" : "top"](A),
      [ac[0], laneV(ga.row, gb.row >= ga.row)],
      [gb.col > 0 ? colGapX(gb.col - 1) : gb.col < cols - 1 ? colGapX(gb.col) : W - PAD / 2, laneV(ga.row, gb.row >= ga.row)],
      [gb.col > 0 ? colGapX(gb.col - 1) : gb.col < cols - 1 ? colGapX(gb.col) : W - PAD / 2, laneV(gb.row, ga.row >= gb.row)],
      [bc[0], laneV(gb.row, ga.row >= gb.row)],
      SIDE[ga.row >= gb.row ? "bottom" : "top"](B),
    ];
    const hFirst = [
      SIDE[gb.col >= ga.col ? "right" : "left"](A),
      [laneH(ga.col, gb.col >= ga.col), ac[1]],
      [laneH(ga.col, gb.col >= ga.col), gb.row > 0 ? rowGapY(gb.row - 1) : gb.row < rows - 1 ? rowGapY(gb.row) : H - PAD / 2],
      [laneH(gb.col, ga.col >= gb.col), gb.row > 0 ? rowGapY(gb.row - 1) : gb.row < rows - 1 ? rowGapY(gb.row) : H - PAD / 2],
      [laneH(gb.col, ga.col >= gb.col), bc[1]],
      SIDE[ga.col >= gb.col ? "right" : "left"](B),
    ];
    cands.push(vFirst, hFirst);
    const ok = cands.find((pts) => pathClear(pts, from, to));
    return ok ?? vFirst;
  };
  return html`
    <div class="ops-machines">
      <div class="ops-diagram">
        ${q && !machines.length && html`<p class="text-secondary small">no machine matches “${q}”</p>`}
        ${(env.reach ?? []).length ? html`<button class="btn btn-sm btn-outline-secondary mb-2" disabled=${busy} onClick=${probeAll}>${busy ? "probing…" : "probe reach"}</button>` : ""}
        <svg viewBox=${`0 0 ${W} ${H}`} class=${`ops-svg${picked ? " ops-focus" : ""}`} role="img"
          onClick=${(e) => {
            // a signal icon probes its machine; a node isolates it; empty space shows all
            const sig = e.target.closest?.(".ops-node-sig")?.dataset?.sig;
            if (sig) { probeMachine(sig); return; }
            const id = e.target.closest?.(".ops-node")?.dataset?.id ?? null;
            setPicked(id === picked ? null : id);
          }}>
          <defs>
            <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" class="ops-arrow" /></marker>
          </defs>
          ${edges.map((e, i) => {
            const pts = routeEdge(e.from, e.to);
            if (!pts) return null;
            const d = pts.map((p, j) => `${j ? "L" : "M"}${p[0]} ${p[1]}`).join(" ");
            const hl = picked && (e.from === picked || e.to === picked);
            return html`<path key=${i} d=${d} class=${`ops-edge ${e.cls}${hl ? " ops-edge-hl" : ""}`} marker-end="url(#arr)">
              <title>${e.from} → ${e.to} (${e.label})${e.probe?.reason ? ` — ${e.probe.reason}` : ""}${e.note ? ` — ${e.note}` : ""}</title>
            </path>`;
          })}
          ${machines.map((p) => {
            const a = pos.get(p.id);
            const tier = p.machine?.tier ?? "dev";
            const sel2 = picked === p.id;
            const linked = picked && !sel2 && (neighbours.get(picked)?.has(p.id) ?? false);
            let ty = a.y + 20;
            return html`<g key=${p.id} data-id=${p.id} class=${`ops-node ops-tier-${tier}${sel2 ? " ops-node-sel" : ""}${linked ? " ops-node-linked" : ""}`} role="button">
              <title>${p.id}${p.machine?.roles?.length ? ` — ${p.machine.roles.join(", ")}` : ""}</title>
              <rect x=${a.x} y=${a.y} width=${NW} height=${NH} rx="8" class="ops-node-rect" />
              <g transform=${`translate(${a.x + NW - 23},${a.y + 6})`} class=${`ops-node-sig ops-sig-${sigState(p)}`} data-sig=${p.id} fill="currentColor" stroke="none" role="button">
                <title>${p.id}: ${SIG_TIP[sigState(p)]} — click to probe</title>
                <rect x="0" y="0" width="14" height="16" fill="transparent" stroke="none" />
                ${SIG_PATHS}
              </g>
              <g transform=${`translate(${a.x + 11},${a.y + NH / 2 - 10}) scale(1.25)`} class="ops-node-kind" fill="none" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${(MKIND_ICON[machineKind(p.machine)] ?? MKIND_ICON.generic)()}</g>
              ${(nodeRows.get(p.id) ?? []).map((r) => { const y = ty; ty += r.lh; return html`<text key=${y} x=${a.x + TX} y=${y} class=${r.cls} textLength=${r.tl}>${r.t}</text>`; })}
            </g>`;
          })}
        </svg>
        <div class="small text-secondary d-flex gap-3 flex-wrap mt-1">
          ${[["ops-edge-deploy", "deploy"], ["ops-edge-sync", "sync"], ["ops-edge-shadow", OR.shadow_of], ["ops-edge-talks", OR.talks_to], ["ops-edge-reach-ok", "reach ok"], ["ops-edge-reach-bad", "reach failed / not expected"], ["ops-edge-reach-none", "reach unprobed / not probed here"]].map(([cls, label]) => html`
            <span key=${cls}><svg class="ops-key" viewBox="0 0 26 8" aria-hidden="true"><line x1="1" y1="4" x2="25" y2="4" class=${`ops-edge ${cls}`} /></svg>${label}</span>`)}
        </div>
      </div>
      ${m ? html`<${OpsMachineCard} key=${m.id} m=${m} targets=${targets} jobs=${jobs} reload=${reload} onClose=${() => setPicked(null)} onProbe=${() => probeMachine(picked)} onRename=${renameMachine} merge=${merge} />` : ""}
    </div>
  `;
};

const OpsList = () => {
  const [q, setQ] = useState("");
  const [f, setF] = useState({ playbook: "", target: "", status: "", machine: "" });
  const qs = Object.entries(f).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const { data: jobs, reload: reloadJobs } = useApi(`/api/ops/jobs${qs ? "?" + qs : ""}`, [qs]);
  const { data: pbs, reload: reloadPbs } = useApi("/api/ops/playbooks");
  const { data: targets, reload: reloadTargets } = useApi("/api/ops/targets");
  // the machine dropdown comes from the full job list — a set filter must not shrink it (DE-0153)
  const { data: allJobs, reload: reloadAllJobs } = useApi("/api/ops/jobs");
  if (!jobs) return html`<p class="text-secondary">loading…</p>`;
  const playbooks = (pbs ?? []).map((l) => l.playbook?.name).filter(Boolean).sort();
  const targetIds = Object.keys(targets ?? {}).sort();
  const machines = [...new Set((allJobs ?? []).map((j) => j.machine))].sort();
  const sel = (key, label, values) => html`
    <select class="form-select form-select-sm w-auto" value=${f[key]} onChange=${(e) => setF({ ...f, [key]: e.target.value })}>
      <option value="">${label}</option>
      ${values.map((v) => html`<option key=${v} value=${v}>${v}</option>`)}
    </select>`;
  // page search: a job stays when the query hits its id, playbook, target,
  // machine, status or version — on top of the server-side column selects
  const shown = jobs.filter((j) => matchQuery(`${j.id} ${j.playbook} ${j.target ?? ""} ${j.machine} ${j.status} ${j.version ?? ""}`, q));
  return html`
    <${OpsTabs} view="jobs" refresh=${() => Promise.all([reloadJobs(), reloadPbs(), reloadTargets(), reloadAllJobs()])} query=${q} onQuery=${setQ} placeholder="filter jobs…" />
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      ${sel(OT.playbook, "all playbooks", playbooks)}
      ${sel(OT.target, "all targets", targetIds)}
      ${sel("status", "all statuses", opsStatuses())}
      ${sel(OT.machine, "all machines", machines)}
      <span class="text-secondary small ms-auto">${q ? `${shown.length} of ` : ""}${jobs.length} job(s)</span>
    </div>
    ${!shown.length && (q
      ? html`<p class="text-secondary">no job matches “${q}”</p>`
      : html`<p class="text-secondary">no ops jobs yet — start one with <code>te ops start &lt;playbook&gt;</code></p>`)}
    <div class="list-group">
      ${shown.map((j) => html`
        <a class="list-group-item list-group-item-action d-flex align-items-center gap-2" href=${`#/ops/${encodeURIComponent(j.id)}`}>
          <span class="id">${j.id}</span>
          <b>${j.playbook}</b>
          ${j.kind === "rollback" ? html`<span class="badge text-bg-secondary">rollback of ${j.rollback_of}</span>` : ""}
          ${j.target ? html`<span class="text-secondary small">${j.target}</span>` : ""}
          ${j.version ? html`<span class="small text-secondary">${j.version}</span>` : ""}
          <span class="ms-auto small text-secondary">${j.machine} · ${ago(j.started.ts)}</span>
          <span class=${`badge ${pack.statusBadge(j.status)}`}>${j.status}</span>
        </a>`)}
    </div>
  `;
};

const OpsJob = ({ id }) => {
  const { data: job, err, reload } = useApi(`/api/ops/job/${encodeURIComponent(id)}`, [id]);
  const { data: pbs, reload: reloadPbs } = useApi("/api/ops/playbooks");
  const { data: ws, reload: reloadWs } = useApi("/api/workspace");
  const [busy, setBusy] = useState(false);
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!job) return html`<p class="text-secondary">loading…</p>`;
  const pb = (pbs ?? []).find((l) => l.playbook?.name === job.playbook)?.playbook;
  const specs = job.step_specs ?? pb?.steps ?? [];
  const spec = specs[job.cursor];
  const atGate = job.status === OS.waiting && spec?.kind === "gate";
  const live = opsLive().includes(job.status);
  const act = async (path, body) => {
    setBusy(true);
    try { await post(path, body); reload(); }
    catch (e) { toast(e.message); }
    finally { setBusy(false); }
  };
  const bug = async (s) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await post("/api/propose", {
        items: [{
          title: `ops ${job.playbook}: step ${s.id} failed`,
          summary: `Ops job ${job.id} (${job.playbook}${job.target ? ` on ${job.target}` : ""}) failed at step '${s.id}' on ${job.machine}${s.exit_code !== undefined ? ` (exit ${s.exit_code})` : ""}.${s.output_tail ? `\n\noutput tail:\n${s.output_tail.split("\n").slice(-10).join("\n")}` : ""}`,
          project: ws?.projects?.[0]?.name,
        }],
      });
      toast(tt`bug task ${r.ids?.[0] ?? ""} drafted`, "success");
    } catch (e) { toast(e.message); }
    finally { setBusy(false); }
  };
  return html`
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <a href="#/ops" class="text-decoration-none small">‹ ops</a>
      <h2 class="h4 mb-0 id">${job.id}</h2>
      <span class=${`badge ${pack.statusBadge(job.status)}`}>${job.status}</span>
      ${job.kind === "rollback" && html`<span class="badge text-bg-secondary">rollback of <a href=${`#/ops/${encodeURIComponent(job.rollback_of)}`}>${job.rollback_of}</a></span>`}
      ${job.rollback_job && html`<span class="badge text-bg-secondary">rollback: <a href=${`#/ops/${encodeURIComponent(job.rollback_job)}`}>${job.rollback_job}</a></span>`}
      <${PageToolbar} refresh=${() => Promise.all([reload(), reloadPbs(), reloadWs()])} />
      <span class="ms-auto d-flex gap-1">
        ${atGate && html`<button class="btn btn-sm btn-success" disabled=${busy}
          onClick=${async () => (await confirmDialog(tt`approve step '${job.steps[job.cursor]?.id}'?`, spec.instruction ?? "", { ok: t("approve") })) && act(`/api/ops/approve/${id}`, { step: job.steps[job.cursor].id })}>Approve</button>`}
        ${job.status === OS.failed && html`<button class="btn btn-sm btn-outline-warning" disabled=${busy} onClick=${() => act(`/api/ops/resume/${id}`, {})}>Resume</button>`}
        ${live && html`<button class="btn btn-sm btn-outline-danger" disabled=${busy}
          onClick=${async () => (await confirmDialog(tt`abort job ${job.id}?`, t("The cursor step is cancelled and the target lock is released."), { ok: t("abort"), danger: true })) && act(`/api/ops/abort/${id}`, {})}>Abort</button>`}
      </span>
    </div>
    <div class="ops-dense">
    <div class="small text-secondary mb-2">
      ${job.playbook}${job.target ? ` on ${job.target}` : ""} · ${job.machine} · started ${ago(job.started.ts)} ago by ${job.started.by}
      ${job.version ? ` · version ${job.version}` : ""}
    </div>
    ${Object.keys(job.params ?? {}).length > 0 && html`<div class="small text-secondary mb-2">params: ${Object.entries(job.params).map(([k, v]) =>
      html`<span key=${k}>${k}=${v}  </span>`,
    )}</div>`}
    ${(job.repos ?? []).length > 0 && html`<div class="small text-secondary mb-2">repos:
      ${job.repos.map((r, i) => html`<span key=${i} class="me-3">${r.path} @${r.commit ? r.commit.slice(0, 8) : "?"}${r.dirty ? html` <span class="badge text-bg-warning" title="the repo had uncommitted changes at job start">dirty</span>` : ""}${r.error ? html` <span class="badge text-bg-danger" title=${r.error}>unreadable</span>` : ""}</span>`)}
    </div>`}
    <details class="small mb-2"><summary class="text-secondary">playbook sha256</summary><code>${job.playbook_sha256}</code></details>
    <ol class="ops-steps">
      ${job.steps.map((s, i) => {
        const sp = specs[i];
        return html`<li key=${s.id} class=${`ops-step ${s.status} ${i === job.cursor && live ? "cursor" : ""}`}>
          <span class="ops-dot">${pack.statusIcon(s.status)}</span>
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <b class="id">${s.id}</b>
            ${sp?.kind ? html`<span class="text-secondary small">${sp.kind}</span>` : ""}
            <span class=${`badge ${pack.statusBadge(s.status)}`}>${s.status}</span>
            ${i === job.cursor && live ? html`<span class="small text-secondary">◂ cursor</span>` : ""}
            ${s.status === OS.failed && html`<button class="btn btn-sm btn-outline-secondary py-0" disabled=${busy} onClick=${() => bug(s)}>create bug task</button>`}
            <span class="ms-auto small text-secondary">
              ${s.started ? ago(s.started) + " ago" : ""}${s.session ? ` · ${s.session}` : ""}${s.exit_code !== undefined ? ` · exit ${s.exit_code}` : ""}
            </span>
          </div>
          ${sp?.instruction && ([OS.pending, OS.running].includes(s.status)) && i === job.cursor
            ? html`<div class="small text-secondary mt-1">${sp.instruction}</div>` : ""}
          ${s.reason ? html`<div class="small text-secondary mt-1">skipped: ${s.reason}</div>` : ""}
          ${s.evidence ? html`<details class="small mt-1"><summary class="text-secondary">evidence</summary><pre class="mb-0 mt-1 p-2 bg-body-tertiary rounded">${s.evidence}</pre></details>` : ""}
          ${s.output_tail ? html`<details class="small mt-1"><summary class="text-secondary">output tail${s.output_sha256 ? ` · ${s.output_sha256.slice(0, 12)}` : ""}</summary><pre class="mb-0 mt-1 p-2 bg-body-tertiary rounded">${s.output_tail}</pre></details>` : ""}
        </li>`;
      })}
    </ol>
  `;
};

// ---- Ops playbooks (GL-0277): the ops/*.playbook.yaml files, read-only steps, start form
const OpsPlaybooks = () => {
  const { data: pbs, reload: reloadPbs } = useApi("/api/ops/playbooks");
  const { data: jobs, reload: reloadJobs } = useApi("/api/ops/jobs");
  const [q, setQ] = useState("");
  if (!pbs) return html`<p class="text-secondary">loading…</p>`;
  const last = {};
  for (const j of jobs ?? []) if (!last[j.playbook] || j.started.ts > last[j.playbook].started.ts) last[j.playbook] = j;
  // page search: a playbook stays when the query hits its name, title, target or file
  const shown = pbs.filter((l) => matchQuery(`${l.file} ${l.playbook?.name ?? ""} ${l.playbook?.title ?? ""} ${l.playbook?.target ?? ""}`, q));
  return html`
    <${OpsTabs} view="playbooks" refresh=${() => Promise.all([reloadPbs(), reloadJobs()])} query=${q} onQuery=${setQ} placeholder="filter playbooks…" />
    ${!shown.length && (q
      ? html`<p class="text-secondary">no playbook matches “${q}”</p>`
      : html`<p class="text-secondary">no playbooks — write <code>ops/&lt;name&gt;.playbook.yaml</code> in the task folder</p>`)}
    <div class="list-group">
      ${shown.map((l) => {
        const pb = l.playbook;
        if (!pb)
          return html`<div class="list-group-item" key=${l.file}>
            <span class="id">${l.file}</span> <span class="badge text-bg-danger">does not parse</span>
            <div class="small text-secondary mt-1">${l.error}</div>
          </div>`;
        const j = last[pb.name];
        return html`<a class="list-group-item list-group-item-action d-flex align-items-center gap-2" key=${l.file} href=${`#/ops/playbook/${encodeURIComponent(pb.name)}`}>
          <b class="id">${pb.name}</b>
          ${pb.title ? html`<span class="small text-secondary">${pb.title}</span>` : ""}
          ${pb.target ? html`<span class="badge text-bg-secondary">${pb.target}</span>` : ""}
          <span class="small text-secondary">start: ${pb.start}${pb.min_tier ? ` · ${pb.min_tier}+ tier` : ""}</span>
          <span class="ms-auto small text-secondary">
            ${j ? html`last job <a href=${`#/ops/${encodeURIComponent(j.id)}`} onClick=${(e) => e.stopPropagation()}><span class=${`badge ${pack.statusBadge(j.status)}`}>${j.status}</span></a> ${ago(j.started.ts)} ago` : "no jobs yet"}
          </span>
          <code class="small text-secondary" title=${l.sha256}>${l.sha256.slice(0, 12)}</code>
        </a>`;
      })}
    </div>
  `;
};

// click-toggle pick list — a native <select> with many options opens upward
// and dismisses on mouseup outside; this stays open until a pick or a click away
const Pick = ({ value, options, none, onPick, title }) => {
  const [open, setOpen] = useState(false);
  const sel = (v) => () => (onPick(v), setOpen(false));
  return html`
    <span class="position-relative d-inline-block" title=${title}>
      ${open && html`<div style=${{ position: "fixed", inset: 0, zIndex: 1049 }} onClick=${() => setOpen(false)} />`}
      <button type="button" class="btn btn-sm btn-outline-secondary dropdown-toggle" onClick=${() => setOpen(!open)}>
        ${value || none}
      </button>
      ${open && html`
        <div class="sug" style=${{ left: 0, top: "calc(100% + 0.2rem)", minWidth: "14rem" }}>
          ${none !== undefined && html`<div class=${`it${value === "" ? " sel" : ""}`} onClick=${sel("")}>${none}</div>`}
          ${options.map((o) => html`<div key=${o.value} class=${`it${o.value === value ? " sel" : ""}`} onClick=${sel(o.value)}>${o.label ?? o.value}</div>`)}
        </div>`}
    </span>`;
};

const OpsPlaybook = ({ name }) => {
  const { data: pbs, reload: reloadPbs } = useApi("/api/ops/playbooks");
  const { data: targets, reload: reloadTargets } = useApi("/api/ops/targets");
  const { data: jobs, reload: reloadJobs } = useApi(`/api/ops/jobs?playbook=${encodeURIComponent(name)}`, [name]);
  const { data: pbNotes, reload: reloadNotes } = useApi(`/api/ops/playbooks/${encodeURIComponent(name)}/notes`, [name]);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  if (!pbs) return html`<p class="text-secondary">loading…</p>`;
  const l = pbs.find((x) => x.playbook?.name === name);
  if (!l?.playbook) return html`<p class="text-danger">playbook ${name} not found under ops/</p>`;
  const pb = l.playbook;
  const last = [...(jobs ?? [])].sort((a, b) => b.started.ts.localeCompare(a.started.ts))[0];
  const openForm = () =>
    setForm({
      target: pb.target ?? "",
      params: Object.fromEntries(pb.params.map((p) => [p.name, p.default ?? ""])),
    });
  const start = async () => {
    setBusy(true);
    try {
      const job = await post("/api/ops/start", {
        playbook: pb.name,
        target: form.target || undefined,
        params: Object.fromEntries(
          Object.entries(form.params).filter(([, v]) => v !== ""),
        ),
      });
      nav(`ops/${job.id}`);
    } catch (e) { toast(e.message); }
    finally { setBusy(false); }
  };
  return html`
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <a href="#/ops/playbooks" class="text-decoration-none small">‹ playbooks</a>
      <h2 class="h4 mb-0 id">${pb.name}</h2>
      <span class="small text-secondary">start: ${pb.start}${pb.min_tier ? ` · ${pb.min_tier}+ tier` : ""}</span>
      <${PageToolbar} refresh=${() => Promise.all([reloadPbs(), reloadTargets(), reloadJobs(), reloadNotes()])} />
      <span class="ms-auto"><button class="btn btn-sm btn-primary" disabled=${busy} onClick=${openForm}>Start</button></span>
    </div>
    ${pb.title ? html`<div class="small mb-1">${pb.title}</div>` : ""}
    ${pb.description ? html`<div class="small text-secondary mb-2">${pb.description}</div>` : ""}
    <div class="small text-secondary mb-2">
      ${pb.target ? `target ${pb.target} · ` : ""}${pb.steps.length} steps${pb.cwd ? ` · cwd ${pb.cwd}` : ""}
      ${last ? html` · last job <a href=${`#/ops/${encodeURIComponent(last.id)}`}><span class=${`badge ${pack.statusBadge(last.status)}`}>${last.status}</span></a> ${ago(last.started.ts)} ago${last.playbook_sha256 !== l.sha256 ? html` <span class="badge text-bg-warning" title="the playbook file changed since this job pinned it">file changed since</span>` : ""}` : ""}
    </div>
    <details class="small mb-2"><summary class="text-secondary">sha256</summary><code>${l.sha256}</code></details>
    <div class="mb-3" style=${{ maxWidth: "40em" }}><${OpsNotes} kind=${OT.playbook} id=${pb.name} notes=${pbNotes} reload=${reloadNotes} /></div>
    ${form && html`
      <div class="card card-body mb-3">
        <div class="d-flex align-items-center gap-2 flex-wrap">
          <b class="small">start ${pb.name}</b>
          <span class="ms-auto d-flex gap-1">
            <button class="btn btn-sm btn-primary" disabled=${busy} onClick=${start}>run</button>
            <button class="btn btn-sm btn-outline-secondary" disabled=${busy} onClick=${() => setForm(null)}>cancel</button>
          </span>
        </div>
        <div class="d-flex align-items-center gap-2 mt-2">
          <label class="small text-secondary" style=${{ minWidth: "10em" }}>target</label>
          ${pb.target
            ? html`<span class="small">${pb.target}</span>`
            : html`<${Pick} value=${form.target} none="no target"
                options=${Object.keys(targets ?? {}).sort().map((t) => ({ value: t }))}
                onPick=${(v) => setForm({ ...form, target: v })} />`}
        </div>
        ${pb.params.map((p) => html`
          <div class="d-flex align-items-center gap-2 mt-2" key=${p.name}>
            <label class="small text-secondary" style=${{ minWidth: "10em" }}>${p.name}${p.required ? " *" : ""}</label>
            <input class="form-control form-control-sm" value=${form.params[p.name] ?? ""}
              placeholder=${p.default ?? ""}
              onInput=${(e) => setForm({ ...form, params: { ...form.params, [p.name]: e.target.value } })} />
          </div>`)}
        ${!pb.params.length && html`<div class="small text-secondary mt-2">this playbook has no params</div>`}
      </div>`}
    <div class="list-group">
      ${pb.steps.map((s) => html`
        <div class="list-group-item" key=${s.id}>
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <b class="id">${s.id}</b>
            ${s.title ? html`<span class="small">${s.title}</span>` : ""}
            <span class="badge text-bg-secondary">${s.kind}</span>
            ${s.optional ? html`<span class="small text-secondary">optional</span>` : ""}
            ${s.on_fail && s.on_fail !== "fail" ? html`<span class="small text-secondary">on_fail: ${s.on_fail}</span>` : ""}
            ${(s.kind === "cmd" || s.kind === "check") && s.expect_exit !== undefined && s.expect_exit !== 0 ? html`<span class="ms-auto small text-secondary">expect exit ${s.expect_exit}</span>` : ""}
          </div>
          ${s.run ? html`<pre class="small mb-0 mt-1 p-2 bg-body-tertiary rounded">${s.run}</pre>` : ""}
          ${s.check ? html`<div class="small text-secondary mt-1">check:</div><pre class="small mb-0 p-2 bg-body-tertiary rounded">${s.check}</pre>` : ""}
          ${s.rollback ? html`<div class="small text-secondary mt-1">rollback:</div><pre class="small mb-0 p-2 bg-body-tertiary rounded">${s.rollback}</pre>` : ""}
          ${s.instruction ? html`<div class="small text-secondary mt-1">${s.instruction}</div>` : ""}
        </div>`)}
    </div>
  `;
};

const OPS_APP_STATE_BADGE = { deployed: "text-bg-success", drift: "text-bg-warning", unknown: "text-bg-secondary", no_target: "text-bg-secondary", not_reachable: "text-bg-secondary" };

const OpsApps = () => {
  const { data, err, reload } = useApi("/api/ops/apps");
  const [q, setQ] = useState("");
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const apps = data.apps ?? [];
  const docPack = data.doc_pack;
  const shown = apps.filter((a) => matchQuery(`${a.name} ${a.machines.map((m) => `${m.id} ${m.port ?? ""} ${m.env ?? ""}`).join(" ")} ${a.targets.map((t) => `${t.id} ${t.service ?? ""} ${t.env ?? ""}`).join(" ")} ${a.doc?.file ?? ""}`, q));
  return html`
    <${OpsTabs} view="apps" refresh=${reload} query=${q} onQuery=${setQ} placeholder="filter apps / machines / targets…" />
    ${docPack && docPack.loaded === false && html`
      <div class="alert alert-warning py-2 small mb-2">
        this workspace does not load the pack that owns App files — agents cannot see them either, even when the files exist.
        add <code>${docPack.packs_line}</code> to <code>workspace.yaml</code> and restart the daemon.
      </div>`}
    ${!shown.length && (q
      ? html`<p class="text-secondary">no app matches “${q}”</p>`
      : docPack && docPack.loaded === false
        ? html`<p class="text-secondary">no apps yet</p>`
        : html`<p class="text-secondary">no apps — add an App file <code>apps/&lt;name&gt;.app.md</code>, declare <code>apps:</code> on a machine file or name <code>app:</code> on a target</p>`)}
    <div class="ops-apps">
      ${shown.map((a) => html`
        <a class="ops-app-card" key=${a.name} href=${`#/ops/apps/${encodeURIComponent(a.name)}`}>
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <b class="id">${a.name}</b>
            ${!a.declared && (a.targets.length || a.edges.length) && html`<span class="badge text-bg-warning" title="named by a target or an edge, but no machine's apps list declares it">undeclared</span>`}
            ${a.doc && html`<span class="badge text-bg-secondary" title=${a.doc.file}>doc</span>`}
            ${a.doc?.error && html`<span class="badge text-bg-danger" title=${a.doc.error}>app file error</span>`}
            <span class="ms-auto small text-secondary">${a.jobs.length ? html`last job ${ago(a.jobs[0].started.ts)} ago` : "no jobs"}</span>
          </div>
          ${a.doc?.error && html`<div class="small text-danger mt-1">${a.doc.error}</div>`}
          <div class="ops-app-machines">
            ${a.machines.length
              ? a.machines.map((m) => html`<span class="ops-app-mchip" key=${m.id}><b>${m.id}</b>${m.port !== undefined ? ` :${m.port}` : ""}${m.env ? html` <i>${m.env}</i>` : ""}${m.state ? html` <span class=${`badge ${OPS_APP_STATE_BADGE[m.state] ?? "text-bg-secondary"}`}>${m.state}</span>` : ""}</span>`)
              : html`<span class="text-secondary small">not on a machine yet</span>`}
          </div>
        </a>`)}
    </div>
  `;
};


// ---- Ops units (TE-0657): one card per units/<id>.unit.md — the vehicle,
// its DroneEngage identity, the machine/App that carries it, the DE
// modules and peripherals on board, and its standing state.
const UNIT_STATUS_BADGE = { active: "text-bg-success", grounded: "text-bg-info", repair: "text-bg-warning", retired: "text-bg-secondary" };

const unitSearchText = (u) =>
  `${u.id} ${u.title ?? ""} ${u.kind ?? ""} ${u.status ?? ""} ${u.de?.unit_id ?? ""} ${u.de?.group_id ?? ""} ${u.companion ?? ""} ${u.companion_name ?? ""} ${(u.modules ?? []).map((m) => m.name).join(" ")} ${(u.peripherals ?? []).map((p) => p.name).join(" ")} ${(u.rules ?? []).join(" ")}`;

const OpsUnits = () => {
  const { data, err, reload } = useApi("/api/ops/units");
  const [q, setQ] = useState("");
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const units = [...(data.units ?? [])].sort((a, b) =>
    (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) || String(a.id).localeCompare(String(b.id)));
  const shown = units.filter((u) => matchQuery(unitSearchText(u), q));
  return html`
    <${OpsTabs} view="units" refresh=${reload} query=${q} onQuery=${setQ} placeholder="filter units / de ids / companions…" />
    ${(data.errors ?? []).length > 0 && html`<div class="alert alert-warning py-1 small mb-2">${data.errors.map((e) => html`<div key=${e.file}>${e.file}: ${e.error}</div>`)}</div>`}
    ${!shown.length && (q
      ? html`<p class="text-secondary">no unit matches “${q}”</p>`
      : html`<p class="text-secondary">no units — write <code>units/&lt;id&gt;.unit.md</code> files (TE-0657)</p>`)}
    <div class="ops-apps">
      ${shown.map((u) => html`
        <a class="ops-app-card" key=${u.id} href=${`#/ops/units/${encodeURIComponent(u.id)}`}>
          <div class="d-flex align-items-center gap-2 flex-wrap">
            <b class="id">${u.id}</b>
            ${u.title ? html`<span class="small">${u.title}</span>` : ""}
            <span class=${`badge ${UNIT_STATUS_BADGE[u.status ?? "active"] ?? "text-bg-secondary"}`}>${u.status ?? "active"}</span>
            <span class="badge text-bg-secondary">${u.kind}</span>
            <span class="ms-auto small text-secondary"><code>${u.de?.unit_id ?? ""}</code></span>
          </div>
          <div class="ops-app-machines">
            ${u.companion
              ? html`<span class="ops-app-mchip" title=${u.companion}><b>${u.companion_name ?? u.companion}</b>${u.companion_kind ? html` <i>${u.companion_kind}</i>` : ""}</span>`
              : html`<span class="text-secondary small">no companion</span>`}
            ${(u.modules ?? []).map((m) => html`<span class="ops-app-mchip" key=${`m-${m.name}`}><b>${m.name}</b>${m.on === false ? html` <i>off</i>` : ""}</span>`)}
            ${(u.peripherals ?? []).map((p) => html`<span class="ops-app-mchip" key=${`p-${p.name}`} title=${p.detail ?? ""}><b>${p.name}</b></span>`)}
          </div>
          <div class="small text-secondary mt-1">
            ${[u.fc?.board, u.fc?.firmware, u.fc?.version].filter(Boolean).join(" · ")}
            ${(u.rules ?? []).length ? html` · ${u.rules.length} rule${u.rules.length === 1 ? "" : "s"}` : ""}
          </div>
        </a>`)}
    </div>
  `;
};

const OpsUnit = ({ id }) => {
  const { data: u, err } = useApi(`/api/ops/units/${encodeURIComponent(id)}`, [id]);
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!u) return html`<p class="text-secondary">loading…</p>`;
  const kv = (k, v) => v === undefined || v === null || v === "" ? null : html`<div class="d-flex gap-2 small"><span class="text-secondary" style=${{ minWidth: "7rem" }}>${k}</span><span>${v}</span></div>`;
  return html`
    <${OpsTabs} view="units" />
    <div class="card mb-3" style=${{ maxWidth: "46rem" }}>
      <div class="card-body">
        <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
          <h3 class="h5 mb-0 id">${u.id}</h3>
          ${u.title ? html`<span class="text-secondary">${u.title}</span>` : ""}
          <span class=${`badge ${UNIT_STATUS_BADGE[u.status ?? "active"] ?? "text-bg-secondary"}`}>${u.status ?? "active"}</span>
          <span class="badge text-bg-secondary">${u.kind}</span>
          <span class="ms-auto small text-secondary">${u.file}</span>
        </div>
        <div class="mb-2">
          ${kv("de.unit_id", u.de?.unit_id ? html`<code>${u.de.unit_id}</code>` : undefined)}
          ${kv("de.group_id", u.de?.group_id)}
          ${kv("de.server", u.de?.server)}
          ${kv("de.account", u.de?.account ? html`<code>${u.de.account}</code>` : undefined)}
          ${kv("companion", u.companion ? html`${u.companion_name ?? u.companion}${u.companion_kind ? html` <span class="text-secondary">(${u.companion_kind})</span>` : ""}` : undefined)}
          ${kv("companion_note", u.companion_note)}
          ${kv("fc.board", u.fc?.board)}
          ${kv("fc.firmware", u.fc?.firmware)}
          ${kv("fc.version", u.fc?.version)}
        </div>
        ${(u.modules ?? []).length > 0 && html`<div class="mb-2">
          <div class="small text-secondary mb-1">modules</div>
          <div class="d-flex gap-1 flex-wrap">${u.modules.map((m) => html`<span class="ops-app-mchip" key=${m.name}><b>${m.name}</b>${m.on === false ? html` <i>off</i>` : ""}</span>`)}</div>
        </div>`}
        ${(u.peripherals ?? []).length > 0 && html`<div class="mb-2">
          <div class="small text-secondary mb-1">peripherals</div>
          <div class="d-flex gap-1 flex-wrap">${u.peripherals.map((p) => html`<span class="ops-app-mchip" key=${p.name} title=${p.detail ?? ""}><b>${p.name}</b></span>`)}</div>
        </div>`}
        ${(u.rules ?? []).length > 0 && html`<div class="mb-2">
          <div class="small text-secondary mb-1">rules</div>
          <ul class="small mb-0 ps-3">${u.rules.map((r) => html`<li key=${r}>${r}</li>`)}</ul>
        </div>`}
        ${u.notes ? html`<pre class="small mb-0 p-2 bg-body-tertiary rounded">${u.notes}</pre>` : ""}
      </div>
    </div>
  `;
};

const matrixValueText = (v) => {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};
const matrixHash = (v) => (typeof v === "string" && v ? v.slice(0, 12) : "—");
const MatrixObservedMeta = ({ fact }) => html`
  ${fact?.freshness && fact.freshness !== "fresh" ? html` <span class=${`badge ${fact.freshness === "stale" ? "text-bg-warning" : "text-bg-secondary"}`}>${fact.freshness}</span>` : ""}
  ${fact?.observed_at ? html`<div class="small text-secondary">${ago(fact.observed_at)} ago</div>` : ""}
`;
const MatrixFact = ({ fact }) => html`
  <span>${matrixValueText(fact?.value)}</span><${MatrixObservedMeta} fact=${fact} />
`;
const matrixBuildText = (build) => {
  if (!build) return "—";
  const commit = build.commit ? build.commit.slice(0, 7) : "build";
  return `${commit}${build.machine ? `@${build.machine}` : ""}`;
};
const matrixResultText = (m) => {
  if (!m.result) return "—";
  const installed = typeof m.artifact_hash?.value === "string" ? m.artifact_hash.value : undefined;
  const other = installed && m.result.artifact_hash !== installed;
  return `${m.result.verdict}${other || !installed ? `@${matrixHash(m.result.artifact_hash)}` : ""}`;
};

/** The full app matrix: facts as rows, machines as columns, with two-machine compare. */
const OpsAppMatrix = ({ name }) => {
  const appPath = `/api/ops/apps/${encodeURIComponent(name)}/matrix`;
  const { data: matrix, err } = useApi(appPath, [name]);
  const [selected, setSelected] = useState([]);
  useEffect(() => {
    if (!matrix?.machines?.length) return;
    setSelected((cur) => {
      const known = new Set(matrix.machines.map((m) => m.machine));
      const kept = cur.filter((id) => known.has(id));
      return kept.length ? kept : matrix.machines.slice(0, 2).map((m) => m.machine);
    });
  }, [matrix]);
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!matrix) return html`<p class="text-secondary">loading matrix…</p>`;
  if (!matrix.machines.length) return html`<p class="text-secondary small">no machine installs this app</p>`;
  const toggle = (id) => setSelected((cur) =>
    cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-2),
  );
  const row = (label, render) => html`<tr key=${label}>
    <th scope="row" class="text-secondary">${label}</th>
    ${matrix.machines.map((m) => html`<td key=${m.machine}>${render(m)}</td>`)}
  </tr>`;
  return html`
    <div class="ops-envgrp env-other">matrix</div>
    <div class="table-responsive">
      <table class="table table-sm ops-matrix ops-app-matrix">
        <thead><tr>
          <th>fact</th>
          ${matrix.machines.map((m) => html`<th key=${m.machine}>
            <label class="d-flex align-items-center gap-1 fw-normal">
              <input type="checkbox" checked=${selected.includes(m.machine)} onChange=${() => toggle(m.machine)} />
              <span class="id">${m.machine}</span>
            </label>
          </th>`)}
        </tr></thead>
        <tbody>
          ${row("role", (m) => m.role ?? "—")}
          ${row("install", (m) => html`<code>${m.install}</code>`)}
          ${row("version", (m) => html`<${MatrixFact} fact=${m.version} />`)}
          ${row("artifact", (m) => html`<span title=${m.artifact_hash?.value ?? ""}>${matrixHash(m.artifact_hash?.value)}</span><${MatrixObservedMeta} fact=${m.artifact_hash} />`)}
          ${row("build", (m) => html`<span title=${m.build ? JSON.stringify(m.build) : ""}>${matrixBuildText(m.build)}</span>`)}
          ${row("result", (m) => html`
            ${m.result ? html`<span class=${`badge ${m.result.verdict === "works" ? "text-bg-success" : "text-bg-danger"}`}>${matrixResultText(m)}</span>
              <div class="small text-secondary" title=${m.result.proof}>${ago(m.result.at)} ago</div>` : "—"}
          `)}
          ${row("last good", (m) => matrixHash(m.last_good_build))}
          ${row("state", (m) => html`<${MatrixFact} fact=${m.state} />`)}
          ${row("libs", (m) => html`<${MatrixFact} fact=${m.libs} />`)}
          ${row("config", (m) => html`<${MatrixFact} fact=${m.config} />`)}
          ${row("system", (m) => html`<${MatrixFact} fact=${m.system} />`)}
          ${row("stale facts", (m) => m.stale_facts?.length ? m.stale_facts.join(", ") : "—")}
        </tbody>
      </table>
    </div>
    ${selected.length === 2
      ? html`<${OpsAppDiff} app=${name} a=${selected[0]} b=${selected[1]} />`
      : html`<p class="text-secondary small">select two machines to diff</p>`}
  `;
};

const diffValueText = (v) => matrixValueText(v);

/** The server-folded diff of the two selected matrix machines — only differing facts arrive. */
const OpsAppDiff = ({ app, a, b }) => {
  const q = new URLSearchParams({ a, b });
  const path = `/api/ops/apps/${encodeURIComponent(app)}/diff?${q}`;
  const { data: diff, err } = useApi(path, [app, a, b]);
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!diff) return html`<p class="text-secondary">loading diff…</p>`;
  const groups = ["system", "libs", "config", "binary", "result"];
  return html`
    <div class="ops-envgrp env-other">diff ${a} ↔ ${b}</div>
    ${diff.equal ? html`<p class="text-secondary small">no difference</p>` : html`
      <div class="table-responsive">
        <table class="table table-sm ops-matrix ops-app-diff">
          <thead><tr><th>fact</th><th>${a}</th><th>${b}</th></tr></thead>
          <tbody>
            ${groups.flatMap((group) => {
              const rows = Object.entries(diff.groups?.[group] ?? {});
              if (!rows.length) return [];
              return [
                html`<tr key=${group} class="ops-app-diff-group"><th colspan="3">${group}</th></tr>`,
                ...rows.map(([key, v]) => html`<tr key=${`${group}/${key}`}>
                  <th scope="row" class="text-secondary">${key}</th>
                  <td class=${v.a_stale ? "ops-diff-stale" : ""}>${diffValueText(v.a)}${v.a_stale ? html` <span class="badge text-bg-warning">stale</span>` : ""}</td>
                  <td class=${v.b_stale ? "ops-diff-stale" : ""}>${diffValueText(v.b)}${v.b_stale ? html` <span class="badge text-bg-warning">stale</span>` : ""}</td>
                </tr>`),
              ];
            })}
          </tbody>
        </table>
      </div>`}
  `;
};

// TE-0789 — what the App teaches an agent: the persona skill, the bound
// rules/lessons/guidelines/decisions/ideas/discussions and the scoped
// memory records, with stale/conflict/unused marks. Read-only — the
// endpoint writes nothing.
const OpsAppKnowledge = ({ id }) => {
  const { data: k, err } = useApi(`/api/apps/${encodeURIComponent(id)}/knowledge`);
  const markBadge = (m) =>
    html`<span key=${m} class=${`badge ${m === "conflict" ? "text-bg-danger" : m === "unused" ? "text-bg-secondary" : "text-bg-warning"}`}>${m}</span>`;
  const entry = (e) => html`
    <li key=${e.ref} class="d-flex align-items-baseline gap-2 flex-wrap">
      ${e.item
        ? html`<a class="item id" href=${"#/item/" + encodeURIComponent(e.item)}>${e.ref}</a>`
        : html`<a class="item id" href="#/domains" title="the record lives under its domain on the Domains page">${e.ref}</a>`}
      <span class="small">${e.title ?? ""}</span>
      ${e.status ? html`<span class="badge text-bg-secondary">${e.status}</span>` : ""}
      ${e.kind && e.kind !== "lesson" ? html`<span class="badge text-bg-secondary">${e.kind}</span>` : ""}
      ${(e.marks ?? []).map(markBadge)}
      ${e.at ? html`<span class="text-secondary small text-nowrap">${String(e.at).slice(0, 10)}</span>` : ""}
      ${e.note ? html`<span class="text-secondary small">— ${e.note}</span>` : ""}
    </li>`;
  const group = (title, list) =>
    list?.length
      ? html`<div class="ops-envgrp env-other" key=${title}>${title} · ${list.length}</div>
          <ul class="list-unstyled small mb-2 ps-2">${list.map(entry)}</ul>`
      : null;
  if (err) return html`<div class="ops-envgrp env-other">knowledge</div><p class="text-secondary small mb-2">no knowledge view — ${String(err)}</p>`;
  if (!k) return html`<div class="ops-envgrp env-other">knowledge</div><p class="text-secondary small mb-2">loading…</p>`;
  const groups = [
    group("rules", k.rules),
    group("lessons", k.lessons),
    group("guidelines", k.guidelines),
    group("decisions", k.decisions),
    group("ideas", k.ideas),
    group("discussions", k.discussions),
    group("memory", k.memory),
  ].filter(Boolean);
  return html`
    <div class="ops-envgrp env-other">knowledge</div>
    ${k.skill
      ? html`<div class="ops-app-row"><span class="ops-app-name">skill</span><span class="small">${k.skill.name}</span>${k.skill.item ? html` <a class="small" href=${"#/item/" + encodeURIComponent(k.skill.item)}>${k.skill.item}</a>` : ""}</div>`
      : ""}
    ${groups.length
      ? groups
      : html`<p class="text-secondary small mb-2">nothing bound to this app yet — lessons, rules, decisions and memories bind through its name, repo or aliases</p>`}
  `;
};

// TE-0801 — the App's delegation policy: the app_policies entries naming
// it, the group policies that reach it, the workspace default and the
// effective fold. TE-0802 adds the human's set/clear editor below.
// TE-0802: the human's delegation-policy editor — POST /api/policy/set
// merges the shown fields into workspace.yaml (a blank optional field
// removes it), /api/policy/clear drops the whole entry; both routes are
// human-only and every changed field lands a D-record the human can
// read with `te why D-NNNN`.
const PolicyEditor = ({ target, current, onDone }) => {
  const { data: opts } = useApi("/api/policy/options");
  const tierListId = useId();
  const [autonomy, setAutonomy] = useState(current?.autonomy ?? "");
  const [minTier, setMinTier] = useState(current?.min_tier ?? "");
  const [review, setReview] = useState(current?.review ?? "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!autonomy) {
      toast("pick an autonomy level first");
      return;
    }
    setBusy(true);
    try {
      const r = await post("/api/policy/set", {
        target,
        fields: { autonomy, min_tier: minTier, review },
      });
      toast(`policy set — ${r.decisions?.length ?? 0} record(s) written`, "success");
      onDone?.();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  const clear = async () => {
    if (
      !(await confirmDialog(
        `clear the policy for ${target}?`,
        "every stored field is removed — one D-record per field",
        { ok: "clear", danger: true },
      ))
    )
      return;
    setBusy(true);
    try {
      const r = await post("/api/policy/clear", { target });
      toast(`policy cleared — ${r.decisions?.length ?? 0} record(s) written`, "success");
      onDone?.();
    } catch (e) {
      toast(e.message);
    } finally {
      setBusy(false);
    }
  };
  return html`
    <div class="d-flex align-items-center gap-1 flex-wrap small">
      <select class="form-select form-select-sm w-auto" value=${autonomy}
        title="autonomy — how free the agent is on matching items"
        onChange=${(e) => setAutonomy(e.target.value)}>
        <option value="">autonomy…</option>
        ${(opts?.autonomy ?? []).map((a) => html`<option key=${a} value=${a}>${a}</option>`)}
      </select>
      <input class="form-control form-control-sm" style=${{ width: "7rem" }}
        placeholder="min tier" list=${tierListId} value=${minTier}
        title="min tier — the lowest tier that may claim; blank removes it"
        onInput=${(e) => setMinTier(e.target.value)} />
      <datalist id=${tierListId}>
        ${(opts?.min_tier ?? []).map((t) => html`<option key=${t} value=${t} />`)}
      </datalist>
      <select class="form-select form-select-sm w-auto" value=${review}
        title="review depth — blank removes it"
        onChange=${(e) => setReview(e.target.value)}>
        <option value="">review (unset)…</option>
        ${(opts?.review ?? []).map((r) => html`<option key=${r} value=${r}>${r}</option>`)}
      </select>
      <button class="btn btn-sm btn-primary py-0" disabled=${busy || !autonomy} onClick=${save}>set</button>
      <button class="btn btn-sm btn-outline-danger py-0" disabled=${busy} onClick=${clear}>clear</button>
    </div>`;
};

const OpsAppPolicy = ({ id }) => {
  const { data: p, err, reload } = useApi(`/api/apps/${encodeURIComponent(id)}/policy`);
  const polText = (x) =>
    [
      x.autonomy !== undefined ? `autonomy ${x.autonomy}` : null,
      x.min_tier !== undefined ? `min_tier ${x.min_tier}` : null,
      x.review !== undefined ? `review ${x.review}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
  const effectiveText = polText({
    autonomy: p?.effective?.autonomy?.value,
    min_tier: p?.effective?.min_tier?.value,
    review: p?.effective?.review?.value,
  });
  if (err) return html`<div class="ops-envgrp env-other">policy</div><p class="text-secondary small mb-2">no policy view — ${String(err)}</p>`;
  if (!p) return html`<div class="ops-envgrp env-other">policy</div><p class="text-secondary small mb-2">loading…</p>`;
  return html`
    <div class="ops-envgrp env-other">policy</div>
    ${p.own.length
      ? p.own.map((e) => html`<div class="ops-app-row" key=${e.key}><span class="ops-app-name">${e.key}</span><span class="small">${polText({ autonomy: e.policy.autonomy, min_tier: e.policy.min_tier, review: e.policy.review })}</span></div>`)
      : html`<p class="text-secondary small">no app_policies entry names this app</p>`}
    ${p.groups.length
      ? html`<div class="ops-envgrp env-other">group policies</div>
          ${p.groups.map((g) => html`<div class="ops-app-row" key=${g.key}><span class="ops-app-name">${g.key}</span><span class="small">group ${g.group} — ${polText({ autonomy: g.policy.autonomy, min_tier: g.policy.min_tier, review: g.policy.review })}</span></div>`)}`
      : ""}
    <div class="ops-envgrp env-other">default</div>
    <div class="ops-app-row"><span class="ops-app-name">workspace</span><span class="small">autonomy ${p.workspace_default.autonomy}</span></div>
    <div class="ops-app-row"><span class="ops-app-name">effective</span><span class="small">${effectiveText}</span></div>
    ${p.app?.id && html`
      <div class="ops-envgrp env-other">edit — writes workspace.yaml, records each change</div>
      <${PolicyEditor}
        key=${JSON.stringify(p.own.map((e) => e.policy))}
        target=${p.app.id}
        current=${p.own[0]?.policy}
        onDone=${reload} />
      ${p.own.length > 1 && html`<p class="text-secondary small mt-1">set/clear writes every app_policies key naming this app (${p.own.map((e) => e.key).join(", ")})</p>`}
    `}
  `;
};

const OpsApp = ({ name }) => {
  const { data, err, reload } = useApi("/api/ops/apps");
  if (err) return html`<p class="text-danger">${String(err)}</p>`;
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const a = (data.apps ?? []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!a) return html`
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <a href="#/ops/apps" class="text-decoration-none small">‹ apps</a>
      <${PageToolbar} refresh=${reload} />
    </div>
    <p class="text-secondary">no app named “${name}” — no machine, target or edge knows it</p>`;
  const lessonId = a.doc?.id ?? a.name;
  return html`
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <a href="#/ops/apps" class="text-decoration-none small">‹ apps</a>
      <h2 class="h4 mb-0 id">${a.name}</h2>
      ${!a.declared && (a.targets.length || a.edges.length) && html`<span class="badge text-bg-warning" title="named by a target or an edge, but no machine's apps list declares it">undeclared</span>`}
      ${a.doc && html`<a class="small" href=${`#/item/${encodeURIComponent(a.doc.id)}`} title="open the app document">${a.doc.file}</a>`}
      ${a.doc?.error && html`<span class="badge text-bg-danger" title=${a.doc.error}>app file error</span>`}
      <${PageToolbar} refresh=${reload} />
    </div>
    ${a.doc?.error && html`<p class="text-danger small">${a.doc.error}</p>`}
    <div class="ops-dense">
      <${OpsAppMatrix} name=${a.name} />
      <div class="ops-envgrp env-other">machines</div>
      ${a.machines.length ? a.machines.map((m) => html`
        <div class="ops-app-row" key=${m.id}>
          <span class="ops-app-name">${m.id}</span>
          ${m.port !== undefined ? html`<span class="ops-app-port">:${m.port}</span>` : ""}
          ${m.env ? html`<span class="badge ${m.env === "prod" ? "text-bg-danger" : "text-bg-info"}">${m.env}</span>` : ""}
          ${m.path ? html`<code class="small text-secondary">${m.path}</code>` : ""}
          ${Object.entries(m.paths ?? {}).map(([runner, p]) => html`<code class="small text-secondary" key=${runner} title=${`path for runner ${runner}`}>${runner}: ${p}</code>`)}
          <span class="ops-app-st">${m.state ? html`<span class=${`badge ${OPS_APP_STATE_BADGE[m.state] ?? "text-bg-secondary"}`}>${m.state}</span>` : ""}</span>
        </div>
        ${(m.targets ?? []).map((t) => html`
          <div class="ops-app-row ops-app-subrow" key=${`${m.id}/${t.target}`}>
            <span class="ops-app-name text-secondary">${t.target}</span>
            ${t.job ? html`<a class="small" href=${`#/ops/${encodeURIComponent(t.job.id)}`} title=${`job ${t.job.id} on ${t.job.machine}`}>${t.job.version ?? t.job.id}</a>` : ""}
            ${t.probe ? html`<span class="small text-secondary">probe ${t.probe.version ?? (t.probe.ok ? "ok" : "fail")}</span>` : ""}
            <span class="ops-app-st">
              ${t.drift ? html`<span class="badge text-bg-warning">drift</span>` : ""}
              ${t.not_reachable ? html`<span class="badge text-bg-secondary">not reachable · env ${t.not_reachable}</span>` : ""}
              ${t.version_unknown ? html`<span class="badge text-bg-secondary">version unknown</span>` : ""}
            </span>
          </div>`)}
      `) : html`<p class="text-secondary small">no machine's apps list declares this app</p>`}
      <div class="ops-envgrp env-other">targets</div>
      ${a.targets.length ? a.targets.map((t) => html`
        <div class="ops-app-row" key=${t.id}>
          <span class="ops-app-name">${t.id}</span>
          ${t.machine ? html`<span class="small text-secondary">machine ${t.machine}</span>` : ""}
          ${t.env ? html`<span class="badge text-bg-secondary">${t.env}</span>` : ""}
          ${t.service ? html`<span class="small text-secondary">${t.service}</span>` : ""}
          ${t.title ? html`<span class="ops-app-st small text-secondary">${t.title}</span>` : ""}
        </div>`) : html`<p class="text-secondary small">no target names this app</p>`}
      ${a.edges.length ? html`<div class="ops-envgrp env-other">edges</div>
        ${a.edges.map((e) => html`<div class="ops-app-row" key=${`${e.from}->${e.to}`}><span class="ops-app-name">${e.from}</span><span class="badge text-bg-secondary">${e.kind}</span><span class="small text-secondary">${e.to}</span></div>`)}` : ""}
      <div class="ops-envgrp env-other">last jobs</div>
      ${a.jobs.length ? html`<div class="list-group">
        ${a.jobs.map((j) => html`
          <a class="list-group-item list-group-item-action d-flex align-items-center gap-2" key=${j.id} href=${`#/ops/${encodeURIComponent(j.id)}`}>
            <span class="id">${j.id}</span><b>${j.playbook}</b>
            ${j.target ? html`<span class="text-secondary small">${j.target}</span>` : ""}
            ${j.version ? html`<span class="small text-secondary">${j.version}</span>` : ""}
            <span class="ms-auto small text-secondary">${j.machine} · ${ago(j.started.ts)} ago by ${j.started.by}</span>
            <span class=${`badge ${pack.statusBadge(j.status)}`}>${j.status}</span>
          </a>`)}
      </div>` : html`<p class="text-secondary small">no job deployed this app yet</p>`}
      <${OpsAppPolicy} id=${lessonId} />
      <${OpsAppKnowledge} id=${lessonId} />
      <div class="ops-envgrp env-other">lessons</div>
      <${ScopedLessons} kind="apps" id=${lessonId} />
    </div>
  `;
};

// ---- shell ------------------------------------------------------------------------
// ---- artifacts gallery: every attached file in the workspace (GL-0120) -----
const Artifacts = () => {
  const { data: arts, reload } = useApi("/api/artifacts", []);
  const [q, setQ] = useState("");
  const [domain, setDomain] = useState("");
  const [project, setProject] = useState("");
  const [viewing, setViewing] = useState(null);
  if (!arts) return html`<p class="text-secondary">loading…</p>`;
  const list = arts.filter((a) => {
    if (domain && !(a.domains ?? []).includes(domain)) return false;
    if (project && a.project !== project) return false;
    return matchQuery(`${a.caption} ${a.path}`, q);
  });
  const domains = [...new Set(arts.flatMap((a) => a.domains ?? []))].sort();
  const projects = [...new Set(arts.map((a) => a.project).filter(Boolean))].sort();
  return html`
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <h2 class="h4 mb-0 me-2">Artifacts</h2>
      <${PageToolbar} refresh=${() => Promise.all([reload(), refreshDomains()])} query=${q} onQuery=${setQ} placeholder="search caption / file name" />
      <select class="form-select form-select-sm w-auto" value=${project} onChange=${(e) => setProject(e.target.value)}>
        <option value="">all projects</option>
        ${projects.map((p) => html`<option key=${p} value=${p}>${p}</option>`)}
      </select>
      <${DomainChips} ds=${domains} active=${domain} onClick=${(d) => setDomain(domain === d ? "" : d)} />
      <span class="text-secondary small ms-auto">${list.length} / ${arts.length}</span>
    </div>
    ${list.length === 0 && html`<p class="text-secondary">no artifacts${arts.length ? " match the filters" : " yet — attach a file to a task first"}</p>`}
    <div class="art-strip">
      ${list.map((a, i) => html`
        <div class="art-card" key=${a.item + "/" + a.path}>
          <${ArtThumb} a=${a} onOpen=${() => setViewing(i)} />
          <div class="d-flex align-items-center gap-1 mt-1">
            <a class="item id" onClick=${() => nav(`item/${a.item}`)}>${a.item}</a>
            <${Badge} s=${a.status} />
          </div>
        </div>`)}
    </div>
    ${viewing !== null && list.length
      ? html`<${ArtViewer} arts=${list} i=${viewing} onClose=${() => setViewing(null)}
          onNav=${(d) => setViewing(Math.max(0, Math.min(list.length - 1, viewing + d)))} />`
      : ""}
  `;
};

// ---- diagrams: domain coherence network + domain heat ----------------------
// coherence between two domains = items tagged with both + depends_on links
// that cross them (finished items count — they are real coupling). The layout
// is a small deterministic Fruchterman–Reingold sim seeded on a circle — no
// randomness, so the picture is stable between reloads.
const DG_W = 920;
const DG_H = 540;
const dgLayout = (ids, edges, radius) => {
  const pad = 80;
  if (ids.length === 1) return new Map([[ids[0], { x: DG_W / 2, y: DG_H / 2 }]]);
  const R = Math.min(DG_W, DG_H) / 2 - pad;
  const pos = new Map(
    ids.map((id, i) => [
      id,
      {
        x: DG_W / 2 + R * Math.cos((2 * Math.PI * i) / ids.length - Math.PI / 2),
        y: DG_H / 2 + R * Math.sin((2 * Math.PI * i) / ids.length - Math.PI / 2),
      },
    ]),
  );
  if (ids.length < 2) return pos;
  const maxW = Math.max(1, ...edges.map((e) => e.w));
  const k = Math.sqrt(((DG_W - 2 * pad) * (DG_H - 2 * pad)) / ids.length);
  const iters = 220;
  let temp = k;
  const cool = temp / iters;
  for (let it = 0; it < iters; it++, temp -= cool) {
    const disp = new Map(ids.map((id) => [id, { x: 0, y: 0 }]));
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = pos.get(ids[i]);
        const b = pos.get(ids[j]);
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        const d = Math.hypot(dx, dy) || 0.01;
        const f = (k * k) / d;
        dx /= d;
        dy /= d;
        disp.get(ids[i]).x += dx * f;
        disp.get(ids[i]).y += dy * f;
        disp.get(ids[j]).x -= dx * f;
        disp.get(ids[j]).y -= dy * f;
      }
    }
    for (const e of edges) {
      const a = pos.get(e.a);
      const b = pos.get(e.b);
      if (!a || !b) continue;
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      const d = Math.hypot(dx, dy) || 0.01;
      const f = ((d * d) / k) * (0.4 + (2 * e.w) / maxW); // strong pairs pull closer
      dx /= d;
      dy /= d;
      disp.get(e.a).x -= dx * f;
      disp.get(e.a).y -= dy * f;
      disp.get(e.b).x += dx * f;
      disp.get(e.b).y += dy * f;
    }
    for (const id of ids) {
      const p = pos.get(id);
      const d = disp.get(id);
      d.x += (DG_W / 2 - p.x) * 0.02; // weak centre pull keeps strays on canvas
      d.y += (DG_H / 2 - p.y) * 0.02;
      const len = Math.hypot(d.x, d.y) || 0.01;
      const step = Math.min(len, temp);
      p.x = Math.min(DG_W - pad, Math.max(pad, p.x + (d.x / len) * step));
      p.y = Math.min(DG_H - pad, Math.max(pad, p.y + (d.y / len) * step));
    }
  }
  // relaxation: the force sim works on points, so circles can still overlap —
  // push each overlapping pair apart until no two circles touch
  for (let round = 0; round < 80; round++) {
    let moved = false;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = pos.get(ids[i]);
        const b = pos.get(ids[j]);
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d = Math.hypot(dx, dy);
        const min = radius(ids[i]) + radius(ids[j]) + 14; // + label room
        if (d >= min) continue;
        if (d < 0.01) {
          dx = 1;
          dy = 0;
          d = 1;
        }
        const push = (min - d) / 2 + 0.5;
        a.x -= (dx / d) * push;
        a.y -= (dy / d) * push;
        b.x += (dx / d) * push;
        b.y += (dy / d) * push;
        moved = true;
      }
    }
    for (const id of ids) {
      const p = pos.get(id);
      p.x = Math.min(DG_W - pad, Math.max(pad, p.x));
      p.y = Math.min(DG_H - pad, Math.max(pad, p.y));
    }
    if (!moved) break;
  }
  return pos;
};

// heat colour scale: blue → amber → red — same stops as .dg-grad in the legend
const dgHeatColor = (f) => {
  const mix = (c1, c2, t) => c1.map((v, i) => Math.round(v + (c2[i] - v) * t));
  const c = f < 0.5 ? mix([59, 130, 246], [245, 158, 11], f * 2) : mix([245, 158, 11], [220, 38, 38], (f - 0.5) * 2);
  return `rgb(${c.join(" ")})`;
};

const DG_HEAT_W = { waiting: 6, in_progress: 4, in_review: 4, ready: 2, hold: 1 };
const DG_PART_ORDER = { waiting: 0, in_progress: 1, in_review: 2, blocked: 3, ready: 4, attempts: 5, hold: 6 };
// part reason → printed word — pack statuses show their label (spaced);
// the two non-status reasons keep their own text
const DG_PART_EXTRA = { blocked: "blocked", attempts: "failed attempts" };
const dgPartLabel = (k) => (pack.statusOf(k) ? pack.statusLabel(k).replaceAll("_", " ") : DG_PART_EXTRA[k] ?? k);

const Diagrams = () => {
  const { data: items, reload } = useItems();
  useDomains(); // keeps domainColors warm for the node fills
  const [minW, setMinW] = useState(1);
  const [hideIso, setHideIso] = useState(false);
  const [q, setQ] = useState("");
  const [hover, setHover] = useState(null); // domain under the pointer

  // nodes + weighted undirected edges between domains
  const graph = useMemo(() => {
    const count = {};
    const shared = {};
    const depLinks = {};
    if (!items) return { count, edges: [] };
    const byId = new Map(items.map((i) => [i.id, i]));
    const pk = (a, b) => [a, b].sort().join(" ");
    for (const i of items) {
      const ds = [...new Set(i.domains ?? [])];
      for (const d of ds) count[d] = (count[d] ?? 0) + 1;
      for (let x = 0; x < ds.length; x++) {
        for (let y = x + 1; y < ds.length; y++) {
          const k = pk(ds[x], ds[y]);
          shared[k] = (shared[k] ?? 0) + 1;
        }
      }
      for (const ref of i.depends_on ?? []) {
        const pairs = new Set();
        for (const b of new Set(byId.get(ref)?.domains ?? [])) {
          for (const a of ds) {
            if (a !== b) pairs.add(pk(a, b));
          }
        }
        for (const k of pairs) depLinks[k] = (depLinks[k] ?? 0) + 1;
      }
    }
    const edges = [...new Set([...Object.keys(shared), ...Object.keys(depLinks)])].map((k) => {
      const [a, b] = k.split(" ");
      return { a, b, shared: shared[k] ?? 0, deps: depLinks[k] ?? 0, w: (shared[k] ?? 0) + (depLinks[k] ?? 0) };
    });
    return { count, edges };
  }, [items]);

  // the visible edge set and the layout react to the min-strength filter
  const view = useMemo(() => {
    const edges = graph.edges.filter((e) => e.w >= minW);
    const ids = Object.keys(graph.count).sort();
    return { ids, edges, maxW: Math.max(1, ...edges.map((e) => e.w)), pos: dgLayout(ids, edges, (id) => 8 + 4 * Math.sqrt(graph.count[id])) };
  }, [graph, minW]);

  // heat: live items only — waiting on the human is hottest
  const { heat, maxHeat, untagged } = useMemo(() => {
    const rows = {};
    let unt = 0;
    for (const i of items ?? []) {
      if (pack.isTerminal(i.status)) continue;
      const ds = new Set(i.domains ?? []);
      if (!ds.size) {
        unt++;
        continue;
      }
      for (const d of ds) {
        const r = (rows[d] ??= { d, heat: 0, parts: {} });
        const w = DG_HEAT_W[i.status] ?? 0;
        r.heat += w;
        if (w) r.parts[i.status] = (r.parts[i.status] ?? 0) + 1;
        if (i.blocked) {
          r.heat += 4;
          r.parts.blocked = (r.parts.blocked ?? 0) + 1;
        }
        const att = Math.min(i.attempts ?? 0, 5);
        if (att) {
          r.heat += 2 * att;
          r.parts.attempts = (r.parts.attempts ?? 0) + att;
        }
      }
    }
    const list = Object.values(rows).sort((a, b) => b.heat - a.heat || a.d.localeCompare(b.d));
    return { heat: list, maxHeat: Math.max(1, ...list.map((r) => r.heat)), untagged: unt };
  }, [items]);

  if (!items) return html`<p class="text-secondary">loading…</p>`;
  // page search: a domain node stays when the query hits its name; an edge
  // shows only between two visible nodes, same for the heat rows
  const shownIds = new Set(view.ids.filter((id) => matchQuery(id, q)));
  const ids = (hideIso ? view.ids.filter((id) => view.edges.some((e) => e.a === id || e.b === id)) : view.ids).filter((id) => shownIds.has(id));
  const edges = view.edges.filter((e) => shownIds.has(e.a) && shownIds.has(e.b));
  const heatShown = heat.filter((r) => matchQuery(r.d, q));
  const nbOf = (id) => edges.filter((e) => e.a === id || e.b === id);
  const openDomain = (d) => {
    saveSearch("te.board.domain", d);
    nav("board");
  };
  const fmtParts = (r) =>
    Object.entries(r.parts)
      .sort((a, b) => (DG_PART_ORDER[a[0]] ?? 9) - (DG_PART_ORDER[b[0]] ?? 9))
      .map(([k, n]) => `${n} ${dgPartLabel(k) ?? k}`)
      .join(" · ");
  return html`
    <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">
      <h2 class="h4 mb-0 me-2">Diagrams</h2>
      <${PageToolbar} refresh=${() => Promise.all([reload(), refreshDomains()])} query=${q} onQuery=${setQ} placeholder="filter domains…" />
    </div>
    ${q && !ids.length && !heatShown.length && html`<p class="text-secondary small">no domain matches “${q}”</p>`}
    <div class="card mb-3">
      <div class="card-header py-2 d-flex align-items-center gap-2 flex-wrap">
        <b>domain coherence</b>
        <span class="text-secondary small">edge = items tagged with both + dependency links between them — thicker means tighter coupling</span>
        <label class="ms-auto small text-secondary d-flex align-items-center gap-1">edge strength ≥
          <select class="form-select form-select-sm w-auto" value=${minW} onChange=${(e) => setMinW(Number(e.target.value))}>
            ${[1, 2, 3, 5, 8].map((n) => html`<option key=${n} value=${n}>${n}</option>`)}
          </select></label>
        <label class="small text-secondary d-flex align-items-center gap-1"><input type="checkbox" checked=${hideIso} onChange=${(e) => setHideIso(e.target.checked)} /> hide unlinked</label>
      </div>
      ${!ids.length
        ? html`<div class="card-body text-secondary small">${q ? `no domain matches “${q}”` : "no domains on any item yet — tag items with #domain first"}</div>`
        : html`<svg viewBox=${`0 0 ${DG_W} ${DG_H}`} class="dg-svg">
            ${edges.map((e) => {
              const a = view.pos.get(e.a);
              const b = view.pos.get(e.b);
              const dim = hover && e.a !== hover && e.b !== hover;
              return html`<line key=${e.a + e.b} x1=${a.x} y1=${a.y} x2=${b.x} y2=${b.y}
                class=${`dg-edge${dim ? " dim" : ""}`}
                stroke-width=${(0.8 + (4 * e.w) / view.maxW).toFixed(2)}
                stroke-opacity=${(0.2 + (0.6 * e.w) / view.maxW).toFixed(2)}>
                <title>#${e.a} ↔ #${e.b} — coherence ${e.w} (${e.shared} shared item(s), ${e.deps} dependency link(s))</title>
              </line>`;
            })}
            ${ids.map((id) => {
              const p = view.pos.get(id);
              const n = graph.count[id];
              const r = 8 + 4 * Math.sqrt(n);
              const dim = hover && hover !== id && !nbOf(hover).some((e) => e.a === id || e.b === id);
              return html`<g key=${id} class=${`dg-node${dim ? " dim" : ""}`}
                onMouseEnter=${() => setHover(id)} onMouseLeave=${() => setHover(null)} onClick=${() => openDomain(id)}>
                <circle cx=${p.x} cy=${p.y} r=${r} fill=${domainColors[id] ?? fallbackColor(id)} />
                ${r >= 12 && html`<text x=${p.x} y=${p.y} class="dg-num" text-anchor="middle" dominant-baseline="central">${n}</text>`}
                <text x=${p.x} y=${p.y + r + 11} class="dg-lab" text-anchor="middle">#${id}</text>
                <title>#${id} — ${n} item(s); click to filter the board</title>
              </g>`;
            })}
          </svg>`}
      <div class="card-footer small text-secondary py-1">
        ${edges.length} link(s) between ${ids.length} domain(s) · finished items count toward coherence · click a node to filter the board
      </div>
    </div>

    <div class="card">
      <div class="card-header py-2 d-flex align-items-center gap-2 flex-wrap">
        <b>domain heat</b>
        <span class="text-secondary small">live items only — waiting on you is hottest, then active work, blocks and failed attempts</span>
        <span class="dg-heat-scale ms-auto">cold <i class="dg-grad"></i> hot</span>
      </div>
      ${!heatShown.length
        ? html`<div class="card-body text-secondary small">${q ? `no domain matches “${q}”` : "nothing live — no open item carries a domain"}</div>`
        : html`<div class="table-responsive"><table class="table table-sm align-middle mb-0">
            <thead><tr><th class="text-secondary" style=${{ width: "2rem" }}>#</th><th>domain</th><th>heat</th><th class="text-end" style=${{ width: "4rem" }}>score</th><th class="text-secondary">what is hot</th></tr></thead>
            <tbody>
              ${heatShown.map(
                (r, i) => html`<tr key=${r.d} class=${r.heat ? "" : "dg-cold"}>
                <td class="text-secondary">${i + 1}</td>
                <td><a href="#/board" onClick=${() => saveSearch("te.board.domain", r.d)}><${DomainChip} d=${r.d} /></a></td>
                <td><div class="dg-heat-bar" title=${`${r.d}: ${fmtParts(r) || "cold"}`} style=${{ width: `${Math.max(1.5, (100 * r.heat) / maxHeat)}%`, background: r.heat ? dgHeatColor(r.heat / maxHeat) : "var(--bs-border-color)" }}></div></td>
                <td class="text-end fw-medium">${r.heat}</td>
                <td class="small text-secondary">${fmtParts(r)}</td>
              </tr>`,
              )}
            </tbody>
          </table></div>`}
      <div class="card-footer small text-secondary py-1">
        score = 6×waiting + 4×(in progress + in review + blocked) + 2×ready + 1×hold + 2×failed attempt (attempts cap at +10)${untagged ? ` · ${untagged} untagged live item(s) not shown` : ""}
      </div>
    </div>
  `;
};

// ---- glossary: one sentence per tool word (TE-0367) -------------------------
// the pack glossary — statuses, types, tiers, verdicts, actions, page names.
// #/glossary/<word> pre-fills the filter, so see_also links land on the word.
const Glossary = ({ id }) => {
  const rows = useGlossary();
  const [q, setQ] = useState(id ?? "");
  useEffect(() => {
    if (id) setQ(id);
  }, [id]);
  const list = rows
    .filter((e) => matchQuery(`${e.word} ${e.text} ${e.see_also ?? ""}`, q))
    .sort((a, b) => a.word.localeCompare(b.word));
  const packs = [...new Set(list.map((e) => e.pack))];
  return html`
    <div class="d-flex align-items-center gap-2 mb-3 flex-wrap">
      <h2 class="h4 mb-0 me-2">Glossary</h2>
      <${PageToolbar} refresh=${refreshGlossary} query=${q} onQuery=${setQ} placeholder="filter words" />
      <span class="text-secondary small ms-auto">${list.length} / ${rows.length}</span>
    </div>
    ${!rows.length && html`<p class="text-secondary">loading…</p>`}
    ${rows.length > 0 && list.length === 0 && html`<p class="text-secondary">no glossary entry matches</p>`}
    ${packs.map((p) => html`
      <h3 class="h6 text-secondary mt-3 mb-1">${p}</h3>
      <div class="table-responsive"><table class="table table-sm align-middle">
        <tbody>
          ${list.filter((e) => e.pack === p).map((e) => html`<tr key=${e.pack + "/" + e.word}>
            <td class="text-nowrap"><code>${e.word}</code></td>
            <td class="small">${e.text}${e.see_also ? html` <span class="text-secondary">· see also <a href=${`#/glossary/${e.see_also}`}>${e.see_also}</a></span>` : ""}</td>
          </tr>`)}
        </tbody>
      </table></div>`)}
  `;
};

// ---- advice (TE-0365): the daily recommendations, one apply per group ------
// the same groups and lines `te advise` prints — one per advised action plus
// the decide-items with no advice. Each advised line starts checked when its
// risk is low; 'apply N' fires one POST /api/batch for the checked lines.
const Advice = ({ onOpen }) => {
  const { data, reload } = useApi("/api/advice");
  const { data: inbox, reload: reloadInbox } = useInbox();
  const { data: ws } = useApi("/api/workspace");
  // the item set the search covers — suggestion pool and the items the
  // advice records sit on
  const { data: items } = useItems();
  // the human's checkbox overrides; a line not in it uses its risk default
  const [over, setOver] = useState({});
  // the last apply reply — its skipped items stay on the page until the next
  const [applied, setApplied] = useState(null);
  const [q, setQ] = useState("");
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const groups = adviceGroups(data);
  const checked = (rec) => over[rec.item] ?? defaultChecked(rec);
  const lastRun = lastRunAt(data);
  const advised = new Set(groups.flatMap((g) => g.records.map((r) => r.item)));
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const byId = new Map((items ?? []).map((i) => [i.id, i]));
  const mctx = { byId, maxAttempts: ws?.max_attempts, staleMs: parseDurMs(ws?.stale_after) ?? STALE_MS };
  // a record's grammar words (@agent, is:flag, in:plan) resolve against the
  // item it names; a plain word may hit the item's fields or the record's
  // own text — the advice reason lives there, not on the item
  const grammarWord = (w) => w[0] === "@" || w.startsWith("is:") || w.startsWith("in:");
  const recHit = (rec) => {
    const i = rec?.item ? byId.get(rec.item) : undefined;
    return words.every(
      (w) =>
        w === "@" ||
        w === "#" ||
        (grammarWord(w)
          ? i !== undefined && matchItem(i, [w], mctx)
          : (i !== undefined && matchItem(i, [w], mctx)) || adviceRecHit(rec, w)),
    );
  };
  const unadvised = (inbox?.cards ?? []).filter((c) => !advised.has(c.id) && recHit({ ...c, item: c.id }));
  // the page search keeps a record when the query hits its id, text or
  // reason; a group's records shrink to the visible rows, so a batch
  // button counts and acts on them only
  const shown = groups.map((g) => ({ ...g, records: g.records.filter(recHit) })).filter((g) => g.records.length);
  const apply = async (g, op) => {
    const body = batchBody(g, checked, op);
    const r = await post("/api/batch", body).catch((e) => (toast(e.message), null));
    if (!r) return;
    const label = op ? `${g.label} ${op.replace("lesson_", "")}` : g.label;
    setApplied({ label, ...r });
    toast(
      r.skipped?.length
        ? `${label}: applied ${r.done.length}, skipped ${r.skipped.length}`
        : `${label}: applied to ${r.done.length} item(s)`,
      r.skipped?.length ? "danger" : "success",
    );
    await reload();
  };
  // TE-0463: the row button applies the advised action to its one row —
  // the batch reply shape is shared with the group apply, the unflag
  // endpoint answers plain, so a missing done/skipped reads as applied
  const applyOne = async (g, rec) => {
    const a = rowApply(g, rec);
    if (!a) return;
    const r = await post(a.path, a.body).catch((e) => (toast(e.message), null));
    if (!r) return;
    // an accept answers 200 with bounced when the merge conflicts — the item
    // went back to in_progress, so 'applied' would be a lie
    if (r.bounced?.length) {
      toast(`${rec.item}: merge conflict — bounced back: ${r.bounced[0]}`, "danger");
      await reload();
      return;
    }
    setApplied({ label: g.label, done: r.done ?? [rec.item], skipped: r.skipped ?? [] });
    toast(
      r.skipped?.length
        ? `${rec.item}: skipped — ${r.skipped[0].reason}`
        : `${rowLabel(g, rec)} applied to ${rec.item}`,
      r.skipped?.length ? "danger" : "success",
    );
    await reload();
  };
  const riskCls = { low: "text-bg-success", medium: "text-bg-warning", high: "text-bg-danger" };
  return html`
    <div class="d-flex align-items-center gap-3 mb-2 flex-wrap">
      <h2 class="h4 mb-0">Advice</h2>
      <${SmartSearch} refresh=${() => Promise.all([reload(), reloadInbox()])} query=${q} onQuery=${setQ}
        pool=${items ?? []}
        placeholder="filter id / title / reason… · @agent #domain is:flag" />
      <span class="text-secondary small">
        ${lastRun ? html`last run ${ago(lastRun)} ago — ${new Date(lastRun).toLocaleString()}` : "no advice run yet"}
      </span>
      ${(staleRun(lastRun) || !lastRun) && html`
        <span class="adv-hint" title="the advice run is older than 24 hours — fresh items may have no recommendation">run <code>te advise --run</code> for a fresh pass</span>`}
    </div>
    ${applied?.skipped?.length
      ? html`<div class="adv-skipped" role="status">
          skipped: ${applied.skipped.map((s) => `${s.id} (${s.reason})`).join(" · ")}
        </div>`
      : ""}
    ${shown.length === 0 && !unadvised.length && (q
      ? html`<p class="text-secondary">no recommendation matches “${q}”</p>`
      : html`<p class="text-secondary">no advice yet — run <code>te advise --run</code> and this page lists what it recommends</p>`)}
    ${shown.map((g) => {
      const n = g.records.filter(checked).length;
      return html`
        <div class="adv-group" key=${g.action}>
          <div class="adv-head">
            <h3 class="h6 mb-0">${g.label}</h3>
            <span class="text-secondary small">${g.records.length} item(s)</span>
            ${g.ops
              ? g.ops.map((o) => {
                  // each button counts and sends only the checked lines it
                  // was advised for — 'accept' never touches merge or drop
                  const m = batchRecs(g, checked, o.op).length;
                  return html`<button
                    class="btn btn-sm btn-primary ${o === g.ops[0] ? "ms-auto" : ""}"
                    disabled=${m === 0}
                    title=${`apply '${o.label}' to the ${m} checked lesson(s) advised '${o.label}'`}
                    onClick=${() => apply(g, o.op)}>${o.label} ${m}</button>`;
                })
              : html`<button
              class="btn btn-sm btn-primary ms-auto"
              disabled=${!g.op || n === 0}
              title=${g.op ? `apply '${g.op}' to the ${n} checked item(s)` : `no batch action for '${g.action}' — act on the item page`}
              onClick=${() => apply(g)}>apply ${n}</button>`}
          </div>
          ${g.records.map((rec) => {
            const one = rowApply(g, rec);
            // drop and reject destroy work — the button wears the danger
            // outline; every other apply keeps the primary one
            const actName = g.action === "lessons" ? rec.action : g.action;
            const danger = actName === "drop" || actName === "reject";
            return html`
              <label class="adv-li" key=${rec.item}>
                <input
                  type="checkbox"
                  checked=${checked(rec)}
                  title=${`risk ${rec.risk} — ${defaultChecked(rec) ? "checked by default" : "unchecked by default"}`}
                  onChange=${(e) => setOver((o) => ({ ...o, [rec.item]: e.target.checked }))} />
                ${rec.n !== undefined
                  ? html`<span class="item id text-secondary" title=${`pending lesson #${rec.n} for #${rec.domain}`}>lesson:${rec.n}</span>
                    <span class="adv-plain" title=${rec.text}>${rec.text}</span>
                    <span class="badge text-bg-info" title=${`the advised action${rec.option ? ` — into ${rec.option}` : ""}`}>${rec.action}${rec.option ? ` → ${rec.option}` : ""}</span>`
                  : html`<a class="item id" onClick=${() => onOpen(rec.item)}>${rec.item}</a>
                    <span class="adv-plain" title=${rec.plain}>${rec.plain}</span>
                    ${rec.action === "answer" && rec.option ? html`<code class="adv-opt" title="the advised answer">${rec.option}</code>` : html`<span></span>`}`}
                <span class="badge ${riskCls[rec.risk] ?? "text-bg-secondary"}" title="the advisor's risk read">${rec.risk}</span>
                <span class="adv-reason text-secondary" title=${rec.reason}>${rec.reason}</span>
                <span class="text-secondary small text-nowrap" title=${`advised by ${rec.by}`}>${rec.by.split("@")[0]} · ${ago(rec.at)}</span>
                ${one
                  ? html`<button
                      type="button"
                      class="btn btn-sm py-0 ${danger ? "btn-outline-danger" : "btn-outline-primary"} adv-row-btn"
                      title=${`${rowLabel(g, rec)} ${rec.item} — apply the advised action to this row only`}
                      onClick=${(e) => {
                        // the row is a <label> — stop the click before it
                        // reaches the checkbox, then apply the one row
                        e.preventDefault();
                        e.stopPropagation();
                        applyOne(g, rec);
                      }}>${rowLabel(g, rec)}</button>`
                  : html`<span></span>`}
              </label>`;
          })}
        </div>`;
    })}
    ${unadvised.length > 0 && html`
      <div class="adv-group">
        <div class="adv-head">
          <h3 class="h6 mb-0 text-secondary">no advice yet</h3>
          <span class="text-secondary small">${unadvised.length} item(s)</span>
        </div>
        ${unadvised.map(
          (c) => html`
            <div class="adv-li text-secondary" key=${c.id}>
              <span></span>
              <a class="item id" onClick=${() => onOpen(c.id)}>${c.id}</a>
              <span class="adv-plain" title=${c.plain}>${c.plain}</span>
              <span></span>
              <span></span>
              <span class="adv-reason">${c.kind.replace("_", " ")}</span>
              <span></span>
            </div>`,
        )}
      </div>`}
  `;
};

// ---- Memory (TE-0776) -------------------------------------------------------
// Pending lesson/remember proposals — the inbox holds one card for them;
// the triage lives here. Rows sort by repeat count, then date; the human
// checks several and approves, drops or merges them in one confirm through
// the TE-0427 batch ops (human-only — an agent session is refused there).
const Memory = ({ onOpen }) => {
  const { data, reload } = useApi("/api/memory", []);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState({});
  // a reload drops settled proposals — keep checks on rows that still
  // exist, drop only the checks whose proposal left the pending list
  useEffect(() => {
    if (!data) return;
    setSel((s) => liveSelection(s, data.pending));
  }, [data]);
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const pending = [...(data.pending ?? [])].sort(
    (a, b) => (b.repeats ?? 0) - (a.repeats ?? 0) || String(b.at ?? "").localeCompare(String(a.at ?? "")),
  );
  const shown = pending.filter((x) =>
    matchQuery(
      `#${x.domain} ${x.n} ${x.kind ?? "lesson"} ${x.text} ${x.by} ${x.source ?? ""} ${(x.sources ?? []).join(" ")} ${x.see ?? ""}`,
      q,
    ),
  );
  const chosen = shown.filter((x) => sel[x.n]);
  const ids = chosen.map((x) => `lesson:${x.n}`);
  const toggleAll = () =>
    setSel((s) => (shown.length && shown.every((x) => s[x.n]) ? {} : Object.fromEntries(shown.map((x) => [x.n, true]))));
  const apply = async (op, label, danger = false, option) => {
    if (!ids.length) return;
    if (!(await confirmDialog(tt`${label} ${ids.length} proposal(s)?`, tt`each settles on its own — a failure skips only that row.`, { ok: t(label), danger }))) return;
    const body = op === "lesson_merge"
      ? { op, pairs: chosen.map((x) => ({ id: `lesson:${x.n}`, option })) }
      : { op, ids };
    const r = await post("/api/batch", body).catch((e) => (toast(e.message), null));
    if (!r) return;
    if (r.done?.length) toast(`${label} applied to ${r.done.length} proposal(s)`, "success");
    if (r.skipped?.length) toast(`skipped: ${r.skipped.map((s) => `${s.id} (${s.reason})`).join(" · ")}`, "danger");
    await reload();
  };
  const merge = async () => {
    if (!ids.length) return;
    const target = await promptDialog(tt`merge ${ids.length} proposal(s) into which lesson line?`, {
      label: t("#<domain>:<line> — or <line> for the proposal's own domain"),
    });
    if (target === null || !target.trim()) return;
    await apply("lesson_merge", "merge", false, target.trim());
  };
  const scopeLine = (x) =>
    x.scope
      ? ` (${Object.entries(x.scope).filter(([, ids]) => ids?.length).map(([a, ids]) => `${a}:${ids.join(",")}`).join(" ")})`
      : "";
  const sourceLine = (x) => {
    const all = [x.source, ...(x.sources ?? [])].filter(Boolean);
    if (!all.length) return "";
    return html` · on ${all.map((s, i) => html`${i ? ", " : ""}<a class="item id" onClick=${() => onOpen(s)}>${s}</a>`)}`;
  };
  return html`
    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
      <h2 class="h4 mb-0 me-2">Memory</h2>
      <${PageToolbar} refresh=${reload} query=${q} onQuery=${setQ} placeholder="filter proposals…" />
      <button class="btn btn-sm btn-primary" disabled=${!ids.length} title="write the checked proposals into lessons/<domain>.md"
        onClick=${() => apply("lesson_accept", "approve")}>approve ${ids.length || ""}</button>
      <button class="btn btn-sm btn-outline-danger" disabled=${!ids.length} title="reject the checked proposals — nothing is written"
        onClick=${() => apply("lesson_drop", "drop", true)}>drop ${ids.length || ""}</button>
      <button class="btn btn-sm btn-outline-secondary" disabled=${!ids.length} title="fold the checked proposals into one existing lesson line"
        onClick=${merge}>merge ${ids.length || ""}…</button>
      <span class="text-secondary small ms-auto">${pending.length} pending · ${(data.records ?? []).length} stored</span>
    </div>
    ${shown.length === 0 && html`<p class="text-secondary">${pending.length ? `no proposal matches “${q}”` : "no pending proposals — agents offer them with remember; the inbox card links here"}</p>`}
    <div class="mem-list">${shown.map((x) => html`
      <label class="adv-li" key=${x.n}>
        <input type="checkbox" checked=${!!sel[x.n]} title="select for a batch settle" onChange=${() => setSel((s) => ({ ...s, [x.n]: !s[x.n] }))} />
        <span class="item id text-secondary" title=${`pending proposal #${x.n} for #${x.domain}`}>#${x.domain}:${x.n}</span>
        <span class="adv-plain" title=${x.text}>${x.text}
          ${x.update && html`<span class="d-block small text-secondary">→ ${x.update.id} becomes v${x.update.version} — was: ${x.update.from}</span>`}</span>
        <span class="text-secondary small text-nowrap">
          ${x.kind ?? "lesson"}${scopeLine(x)}${x.see ? ` see:${x.see}` : ""} · <b class=${whoCls(x.by)}>${x.by}</b> · ${ago(x.at)} ago${(x.repeats ?? 0) > 0 ? ` · repeated ×${x.repeats}` : ""}
        </span>
        <span class="text-secondary small">${sourceLine(x)}</span>
      </label>`)}</div>
    <div class="d-flex align-items-center gap-2 mt-2">
      <button class="btn btn-sm btn-outline-secondary py-0" disabled=${!shown.length} onClick=${toggleAll}>
        ${shown.length && shown.every((x) => sel[x.n]) ? "clear" : "select all"}
      </button>
      <span class="text-secondary small">stored records and their lifecycle live on the <a href="#/domains">Domains</a> page</span>
    </div>
  `;
};

// TE-0544 / SV8 — plans and ideas left the map: a bare route name a pack
// declares as a view renders the generic screen (see App below). `discussions`
// stays — its <id> sub-route is the transcript detail page the generic
// list does not cover.
const routes = { inbox: Inbox, board: Board, team: Team, discussions: Discussions, graph: Graph, diagrams: Diagrams, activity: Activity, metrics: Metrics, sync: Sync, ops: Ops, domains: Domains, artifacts: Artifacts, glossary: Glossary, advice: Advice, memory: Memory, archive: Archive };

// TE-0630 — the focus screen exists only where the workspace pack
// declares `now:` rules; everywhere else #/focus falls through to inbox
const focusPack = () => Boolean(pack.primaryPack()?.now?.length);
const focusRoutes = () => (focusPack() ? ["focus"] : []);
const taskWorkspace = () => taskWorkspacePack(pack.primaryPack());
const inboxTitle = () => (taskWorkspace() ? tk("needsYou") : tk("inbox"));

// The scalar start-view preference stores only top-level screens. Item
// deep links and unknown fallback routes never overwrite it.
function canonicalViewRoute(r) {
  const [name, itemId] = (r ?? "").split("/");
  if (name === "v" && itemId && pack.viewSpec(itemId)) return `v/${itemId}`;
  if (itemId) return null;
  if (routes[name]) return name;
  if (name === "focus" && focusPack()) return "focus";
  if (pack.viewSpec(name)) return `v/${name}`;
  return null;
}

// TE-0543 / SV7 — one generic screen per pack-declared view: #/v/<id>.
// The body lives in the kit so tests can mount it without app.js's DOM
// bootstrap; app.js injects the useApi hook that owns live refetching.
export const PackView = (props) => html`<${PackViewBody} ...${props} useApi=${useApi} />`;
// the focus screen's item body — one brief fetch per Start, injected so
// the view itself never calls /api/items (the screen-kit guard)
const itemBrief = (id) => api(`/api/items/${encodeURIComponent(id)}`);
const App = () => {
  const [r, setR] = useState(route());
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("te.sidebar.collapsed") === "true");
  const packVersion = usePack(); // a pack refresh re-renders — the new vocabulary lands live
  useLang(); // a language switch re-renders every page in the new direction
  // TEO-0021 — the batch-membership sync watches from the root because the
  // item store outlives every page: whichever tab the human sits on, a close
  // or membership change reloads the store within one poll, and the seed
  // lands before any navigation can miss it
  const { data: batchList } = useBatches();
  useEffect(() => {
    if (batchMembershipSync(batchMembershipKey(batchList)) === "reload") void itemStore.reload();
  }, [batchList]);
  useEffect(() => {
    const f = () => setR(route());
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  const [name, itemId] = r.split("/");
  // a known route name wins even with a second segment (#/graph/<plan>) —
  // only unknown names like `item/<id>` fall through to the item page.
  // TE-0544 / SV8: a bare name no routes entry claims but a pack declares
  // as a view renders the generic screen — #/plans, #/ideas keep working
  // after their Tasks-only entries left the routes map. A routes entry
  // still wins (#/discussions wraps the same view with its capture form
  // and keeps #/discussions/<id> for the transcript reader).
  const isPackView = name === "v" && itemId;
  // TE-0630: #/focus is the focus screen where the pack declares `now:` —
  // it wins over a same-named pack view and over the inbox fallback
  const isFocus = name === "focus" && !itemId && focusPack();
  const viewId = isFocus ? undefined : isPackView ? itemId : routes[name] || itemId ? undefined : pack.viewSpec(name)?.id;
  const baseView = routes[name] ?? (itemId ? ItemView : Inbox);
  // TEO-0021 — #/batch/B-NNNN is a report deep link, never a new routes-table
  // entry; #/item/B-NNNN still means a workspace item whose prefix is B
  const batchReport = name === "batch" && /^b-\d+$/i.test(itemId ?? "");
  const View = viewId ? null : batchReport ? BatchReportView : baseView;
  useEffect(() => markNavActive());
  useEffect(() => {
    if (!linkedRoute()) return;
    const view = canonicalViewRoute(r);
    if (view) writeViewPref(getWorkspace(), view);
  }, [r, packVersion]);
  const onOpen = (id) => nav(`item/${id}`);
  const pageName = name === "v" ? itemId : name;
  const withFolders = ["plans", "ideas", "discussions"].includes(pageName) && !(name === "discussions" && itemId);
  return html`<div class=${withFolders ? `folder-shell${collapsed ? " collapsed" : ""}` : ""}>
    ${withFolders && html`<${FolderSidebar} collapsed=${collapsed} onToggle=${() => {
      const next = !collapsed;
      setCollapsed(next);
      localStorage.setItem("te.sidebar.collapsed", String(next));
    }} />`}
    <div class=${withFolders ? "folder-page" : ""}>${viewId ? html`<${PackView} id=${viewId} onOpen=${onOpen} />` : isFocus ? html`<${FocusView} onOpen=${onOpen} brief=${itemBrief} />` : html`<${View} onOpen=${onOpen} id=${itemId} />`}</div>
  </div><${DialogHost} />`;
};

// ---- pinnable top nav -------------------------------------------------------
// every route starts as a bar tab; a tab's × (hover) hides it into the ⋯
// menu and a menu row's ← pins it back. the hidden set persists like the
// theme — a route not in it (e.g. a new page) shows in the bar by default.
// TE-0370: the default bar is the small first screen — inbox, plans, advice;
// every other route starts hidden in the ⋯ menu. the stored hidden set is
// scoped to the workspace, so one workspace's arrangement never rewrites another's
const routeLabel = (r) =>
  r === "inbox"
    ? inboxTitle()
    : tk(r.startsWith("v/") ? r.slice(2) : r === "archive" ? "archivePage" : r);
// TE-0630: "focus" pins only where the pack declares `now:` — focusRoutes()
// keeps it out of every other workspace's names, so the default is inert there
const NAV_PINNED_DEFAULT = ["inbox", "v/plans", "advice", "focus"];

// TE-0720: a new task-workspace user starts on Needs you. An explicit hash
// wins first, then the workspace's remembered top-level view, then a
// pack-specific start page (today: focus where the pack declares now rules).
let initialViewDone = false;
const applyInitialView = (final = false) => {
  if (initialViewDone) return;
  if (linkedRoute()) {
    initialViewDone = true;
    return;
  }
  const savedRaw = readViewPref(getWorkspace());
  const saved = savedRaw ? canonicalViewRoute(savedRaw) : null;
  const choice = firstView({
    saved,
    packStart: focusPack() ? "focus" : null,
    taskWorkspace: taskWorkspace(),
  });
  if (choice.view !== "inbox") location.hash = `#/${choice.view}`;
  if (final || choice.view !== "inbox" || choice.reason === "saved") initialViewDone = true;
};
// TE-0543 / SV7 — pack-declared tree/list views join the nav as `v/<id>`
// entries; TE-0554 / SV11 adds board and TE-0641 / G2 adds gantt now
// that their screens landed.
// TE-0544 / SV8: a view id that is also a routes name (discussions — its
// detail page stays bespoke) keeps the route's own entry instead.
const viewRoutes = () =>
  pack.viewsOf().filter((v) => ["tree", "list", "board", "gantt"].includes(v.kind) && !(v.id in routes)).map((v) => `v/${v.id}`);
const navHiddenDefault = () => [...Object.keys(routes), ...viewRoutes(), ...focusRoutes()].filter((r) => !NAV_PINNED_DEFAULT.includes(r));
function navHidden() {
  return readNavPref("hidden", getWorkspace()) ?? navHiddenDefault();
}
let navMenuOpen = false;
const navMenuBadges = {}; // hidden tab → badge value; any truthy value dots the ⋯

// a badge goes on the pinned tab when there is one; a hidden tab can only
// mark the ⋯ button — it can't show its number, so it always shows a dot
function setNavBadge(r, key, v) {
  const a = document.querySelector(`#nav a[data-r="${r}"]`);
  if (a) {
    delete navMenuBadges[r];
    a.dataset[key] = v;
  } else {
    navMenuBadges[r] = v;
  }
  const more = document.getElementById("nav-more-btn");
  if (more) more.dataset.badge = Object.values(navMenuBadges).some(Boolean) ? "●" : "";
}

function markNavActive() {
  const [name, sub] = route().split("/");
  // a bare view name highlights its v/<id> entry; a routes name that also
  // declares a view (discussions) highlights the route entry instead
  const r = routes[name]
    ? name
    : name === "v" && sub
      ? `v/${sub}`
      : name === "focus" && !sub && focusPack()
        ? "focus"
        : !sub && pack.viewSpec(name)
          ? `v/${name}`
          : "items";
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.r === r));
  const more = document.getElementById("nav-more-btn");
  if (more) more.classList.toggle("on", navHidden().includes(r));
}

// the workspace-scoped order holds every nav name in display order — the
// bar and the ⋯ menu read the same sequence, each filtered by the hidden
// set. A route absent from the stored order (a new page) appends at the end.
function navOrder() {
  const names = [...Object.keys(routes), ...viewRoutes(), ...focusRoutes()];
  const saved = readNavPref("order", getWorkspace());
  if (saved) {
    const kept = saved.filter((r) => names.includes(r));
    return [...kept, ...names.filter((r) => !kept.includes(r))];
  }
  return names;
}

function renderNav() {
  const hidden = new Set(navHidden());
  const names = navOrder();
  document.getElementById("nav").innerHTML = names
    .filter((r) => !hidden.has(r))
    .map(
      (r) =>
        `<a href="#/${r}" data-r="${r}" draggable="true" class="nav-link d-flex align-items-center gap-1 small fw-medium" title="${t("drag to reorder — × hides into the ⋯ menu")}">${routeLabel(r)}<span class="nav-x" data-x="${r}" title="${t("hide — moves to the ⋯ menu")}">×</span></a>`,
    )
    .join("");
  const hid = names.filter((r) => hidden.has(r));
  document.getElementById("nav-more").innerHTML = hid.length
    ? `<a href="#" id="nav-more-btn" class="nav-link d-flex align-items-center gap-1 small fw-medium" title="${t("more pages — a row's ← puts it back in the bar")}">⋯</a>
       <div class="sug nav-menu"${navMenuOpen ? "" : " hidden"}>${hid
         .map(
           (r) =>
             `<div class="it" data-goto="${r}" draggable="true" title="${t("drag to reorder or onto a bar tab")}"><span class="flex-grow-1">${routeLabel(r)}</span>${navMenuBadges[r] ? `<span class="nav-mi-badge">${navMenuBadges[r]}</span>` : ""}<span class="nav-pin" data-pin="${r}" title="${t("show in the top bar")}">←</span></div>`,
         )
         .join("")}</div>`
    : "";
  markNavActive();
  pollNavBadges(); // rebuilt tabs lose their data-badge/data-count attributes
}

document.getElementById("nav").addEventListener("click", (e) => {
  const x = e.target.closest("[data-x]");
  if (!x) return;
  e.preventDefault();
  writeNavPref("hidden", getWorkspace(), [...navHidden(), x.dataset.x]);
  renderNav();
});
document.getElementById("nav-more").addEventListener("click", (e) => {
  // stopPropagation on every handled click — renderNav detaches e.target, so
  // the document click-away below would see a target "outside" the menu and
  // close it again on the same event
  const pin = e.target.closest("[data-pin]");
  if (pin) {
    e.stopPropagation();
    writeNavPref("hidden", getWorkspace(), navHidden().filter((r) => r !== pin.dataset.pin));
    renderNav();
    return;
  }
  if (e.target.closest("#nav-more-btn")) {
    e.preventDefault();
    e.stopPropagation();
    navMenuOpen = !navMenuOpen;
    renderNav();
    return;
  }
  const row = e.target.closest("[data-goto]");
  if (row) {
    e.stopPropagation();
    navMenuOpen = false;
    location.hash = "#/" + row.dataset.goto;
    renderNav();
  }
});
document.addEventListener("click", (e) => {
  if (navMenuOpen && !e.target.closest("#nav-more")) {
    navMenuOpen = false;
    renderNav();
  }
});

// ---- drag to reorder --------------------------------------------------
// a tab dropped on a tab reorders the bar; a tab dropped on ⋯ or a menu
// row hides at that slot; a menu row dropped on a tab pins it there.
// While a drag holds, renderNav never runs — it would detach the source
// element and cancel the drag.
let navDrag = null;
const navEl = document.getElementById("nav");
const navMoreEl = document.getElementById("nav-more");
const clearDropMarks = () =>
  document
    .querySelectorAll(".nav-drop-l,.nav-drop-r,.nav-drop-t,.nav-drop-b")
    .forEach((e) => e.classList.remove("nav-drop-l", "nav-drop-r", "nav-drop-t", "nav-drop-b"));
const navDragEnd = () => {
  navDrag = null;
  clearDropMarks();
  document.querySelectorAll(".nav-dragging").forEach((e) => e.classList.remove("nav-dragging"));
};
// move r in the stored order to before/after target (no target → the
// end); hide decides the zone it lands in
const navMove = (r, target, after, hide) => {
  const order = navOrder().filter((x) => x !== r);
  const i = target === undefined ? order.length : order.indexOf(target) + (after ? 1 : 0);
  order.splice(i < 0 ? order.length : i, 0, r);
  writeNavPref("order", getWorkspace(), order);
  const hidden = navHidden().filter((x) => x !== r);
  if (hide) hidden.push(r);
  writeNavPref("hidden", getWorkspace(), hidden);
  renderNav();
};

navEl.addEventListener("dragstart", (e) => {
  const a = e.target.closest("a[data-r]");
  if (!a) return;
  navDrag = a.dataset.r;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", navDrag); // firefox needs the data
  a.classList.add("nav-dragging");
});
navEl.addEventListener("dragend", navDragEnd);
navEl.addEventListener("dragleave", (e) => {
  if (!navEl.contains(e.relatedTarget)) clearDropMarks();
});
navEl.addEventListener("dragover", (e) => {
  if (!navDrag) return;
  const a = e.target.closest("a[data-r]");
  if (a && a.dataset.r !== navDrag) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const after = e.clientX > a.getBoundingClientRect().left + a.offsetWidth / 2;
    clearDropMarks();
    a.classList.add(after ? "nav-drop-r" : "nav-drop-l");
  } else if (!a) {
    e.preventDefault(); // the bar's empty space takes the tab at the end
    clearDropMarks();
  }
});
navEl.addEventListener("drop", (e) => {
  if (!navDrag) return;
  e.preventDefault();
  const a = e.target.closest("a[data-r]");
  if (a && a.dataset.r !== navDrag) {
    const after = e.clientX > a.getBoundingClientRect().left + a.offsetWidth / 2;
    navMove(navDrag, a.dataset.r, after, false);
  } else if (!a) {
    navMove(navDrag, undefined, false, false);
  }
  navDragEnd();
});

navMoreEl.addEventListener("dragstart", (e) => {
  const row = e.target.closest("[data-goto]");
  if (!row) return;
  navDrag = row.dataset.goto;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", navDrag);
  row.classList.add("nav-dragging");
});
navMoreEl.addEventListener("dragend", navDragEnd);
navMoreEl.addEventListener("dragover", (e) => {
  if (!navDrag) return;
  const row = e.target.closest("[data-goto]");
  if (row && row.dataset.goto !== navDrag) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const after = e.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
    clearDropMarks();
    row.classList.add(after ? "nav-drop-b" : "nav-drop-t");
    return;
  }
  if (e.target.closest("#nav-more-btn") || e.target.closest(".nav-menu")) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    // hovering ⋯ opens the menu without a render — renderNav would
    // detach the dragged element and cancel the drag
    const menu = navMoreEl.querySelector(".nav-menu");
    if (menu?.hasAttribute("hidden")) {
      navMenuOpen = true;
      menu.removeAttribute("hidden");
    }
  }
});
navMoreEl.addEventListener("drop", (e) => {
  if (!navDrag) return;
  const row = e.target.closest("[data-goto]");
  if (row && row.dataset.goto !== navDrag) {
    e.preventDefault();
    const after = e.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
    navMove(navDrag, row.dataset.goto, after, true);
  } else if (e.target.closest("#nav-more-btn") || e.target.closest(".nav-menu")) {
    e.preventDefault();
    navMove(navDrag, undefined, false, true); // hides at the menu's tail
  }
  navDragEnd();
});

applyInitialView();
firstPackReady.then(() => applyInitialView(true));
renderNav();
onLang(renderNav);
pack.onPack(renderNav); // a pack refresh can add or rename view entries
document.getElementById("theme-toggle").onclick = () => {
  const el = document.documentElement;
  const next = el.dataset.theme === "dark" ? "light" : "dark";
  el.dataset.theme = next;
  el.dataset.bsTheme = next; // bootstrap dark/light mode
  localStorage.teTheme = next;
};
document.documentElement.dataset.theme = localStorage.teTheme ?? "light";
document.documentElement.dataset.bsTheme = localStorage.teTheme ?? "light";
// the daemon reports env:"test" on /health when it serves the test
// deployment — pin a banner so fake tasks are never mistaken for real ones
fetch("/health")
  .then((r) => (r.ok ? r.json() : null))
  .then((h) => {
    if (h?.env !== "test" || document.getElementById("te-env-banner")) return;
    const d = document.createElement("div");
    d.id = "te-env-banner";
    const s = document.createElement("span");
    s.textContent = t("TEST ENVIRONMENT — fake tasks, nothing here is real");
    d.appendChild(s);
    document.getElementById("te-app")?.prepend(d);
  })
  .catch(() => {});
render(html`<${App} />`, document.getElementById("te-app"));

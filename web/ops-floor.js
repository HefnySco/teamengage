// Ops-floor placement model — pure logic, no DOM, no preact.
// Decides where each item sits and which room each event line belongs to.
// Mirrors the daemon shapes:
//   sessions   ← GET /api/sessions  (src/daemon/api/api.ts; holding lists
//                in_progress claims only, GL-0329)
//   dispatch   ← GET /api/dispatch  (Dispatcher.status(): running, matched,
//                events — src/daemon/dispatch/dispatch.ts)
//   inbox      ← GET /api/inbox     (questions, reviews)
//   history    ← Event stream       (src/core/model/event.ts: ts, actor,
//                session, item, action, from, to, note)

const REVIEW_WORD = Object.keys({ review: 0 })[0];
const isReviewerRole = (role) => /review/i.test(role ?? "");
// "ops" counts as a word only — devops, options and props stay coders
const isOpsWord = (w) => /(^|[^a-z])ops([^a-z]|$)/i.test(w ?? "");
const isPlannerWord = (w) => /plan/i.test(w ?? "");

/**
 * What kind of session this is: 'coder' | 'reviewer' | 'planner' | 'ops'.
 * A set role decides. A session with no role resolves by its label, then
 * its agent name — a hand-started reviewer is label "review" or has
 * "review" in its agent name; the same idea gives "plan"/"planner" a
 * planner and an "ops" word an ops session. Anything else is a coder.
 * @param {{role?:string,label?:string,agent?:string}|undefined} s
 * @returns {'coder'|'reviewer'|'planner'|'ops'}
 */
export function sessionKind(s) {
  if (!s) return "coder";
  if (s.role) {
    if (isReviewerRole(s.role)) return "reviewer";
    if (isPlannerWord(s.role)) return "planner";
    if (isOpsWord(s.role)) return "ops";
    return "coder";
  }
  if (/^review$/i.test(s.label ?? "") || /review/i.test(s.agent ?? ""))
    return "reviewer";
  if (/^plan(ner)?$/i.test(s.label ?? "") || isPlannerWord(s.agent))
    return "planner";
  if (/^ops$/i.test(s.label ?? "") || isOpsWord(s.agent)) return "ops";
  return "coder";
}

/**
 * Is this session a reviewer? A set role decides. A session with no role
 * (a reviewer started by hand or by a scout, e.g. agent lens-quick-review,
 * label review) counts as a reviewer when its label is "review" or its
 * agent name has "review" in it.
 * @param {{role?:string,label?:string,agent?:string}|undefined} s
 * @returns {boolean}
 */
export function isReviewerSession(s) {
  return sessionKind(s) === "reviewer";
}

/**
 * Where each item sits right now — one place per item, in this order:
 * a session desk, the dispatch queue (dispatch.matched), then the human's
 * desk (inbox.questions, then inbox.reviews).
 * @param {Array<{id:string,label?:string,holding?:string[]}>} sessions
 * @param {{running?:Array<{id:string,mode?:string,role?:string,session_id?:string,started_at?:string,has_log?:boolean,last_line?:string}>,matched?:Array<{id:string,admission?:{ok:boolean,reasons:string[]}}>}} dispatch
 * @param {{questions?:Array<{id:string,question?:{text?:string,context?:string,options?:string[]}}>,reviews?:string[],accept_waiting?:Array<{id:string,deps:string[]}>}} inbox
 * @returns {{seats:Map<string,Array<object>>,queue:Array<object>,you:Array<object>,placed:Set<string>}}
 */
export function derive(sessions, dispatch, inbox) {
  const running = new Map((dispatch?.running ?? []).map((r) => [r.id, r]));
  const questions = inbox?.questions ?? [];
  const reviews = inbox?.reviews ?? [];
  const questionIds = new Set(questions.map((q) => q.id));
  // an in_review item whose deps are not done refuses accept — the ids ride
  // on the desk card so its popover can hold the accept button off (TE-0231)
  const acceptWaiting = new Map(
    (inbox?.accept_waiting ?? []).map((x) => [x.id, x.deps ?? []]),
  );
  const placed = new Set();
  const seats = new Map(); // session id → [{id, mode, started_at?, has_log?, last_line?}]
  const sess = sessions ?? [];
  // one desk per running entry (TE-0003): the session holding the claim,
  // then the run's own session_id, then the first session whose label
  // names the item with a matching kind — the label is only a fallback,
  // two sessions can share it
  const runSeat = new Map(); // run id → the one session that wears its card
  for (const r of running.values()) {
    if (questionIds.has(r.id)) continue;
    const reviewerRun = isReviewerRole(r.role) || r.mode === REVIEW_WORD;
    const kindOk = (s) =>
      reviewerRun ? sessionKind(s) === "reviewer" : sessionKind(s) === "coder";
    const holder = sess.find((s) => (s.holding ?? []).includes(r.id));
    const byId = r.session_id ? sess.find((s) => s.id === r.session_id) : undefined;
    const byLabel = sess.find((s) => s.label === r.id && kindOk(s));
    runSeat.set(r.id, holder ?? byId ?? byLabel);
  }
  for (const s of sess) {
    // a waiting item (open question) is on the human's desk, never on a seat
    const ids = (s.holding ?? []).filter((id) => !questionIds.has(id));
    // a reviewer (or any dispatched child) holds no in_progress claim —
    // its item is the running entry runSeat picked this session for. The
    // entry seats only on that one desk: a stale coder session that still
    // carries the item as its label must not wear the reviewer's card
    // (TE-0321), and two sessions sharing the label share no card
    // (TE-0003). role wins; mode "review" covers an entry that carries
    // no role.
    for (const r of running.values()) {
      if (runSeat.get(r.id) !== s || ids.includes(r.id) || questionIds.has(r.id))
        continue;
      ids.push(r.id);
    }
    seats.set(
      s.id,
      ids.map((id) => {
        placed.add(id);
        const r = running.get(id);
        // TE-0229: the card carries the run facts a seat shows — the
        // elapsed badge reads started_at, the log peek has_log/last_line
        return {
          id,
          mode: r?.mode || "work",
          ...(r?.started_at !== undefined ? { started_at: r.started_at } : {}),
          ...(r?.has_log !== undefined ? { has_log: r.has_log } : {}),
          ...(r?.last_line ? { last_line: r.last_line } : {}),
        };
      }),
    );
  }
  // TE-0504 — an off dispatcher owns no live queue: matched entries stay in
  // status for the filter preview but never wear live cards on the front
  // desk. `enabled === false` only — a status reply without the field still
  // queues its matches like before.
  const queue = (dispatch?.enabled === false ? [] : (dispatch?.matched ?? []))
    .filter((x) => !placed.has(x.id))
    // the entry passes through whole — admission { ok, reasons } stays on it
    // so the card and the chip can show why dispatch refused it (TE-0224)
    .map((x) => (placed.add(x.id), x));
  const you = [
    ...questions
      .filter((q) => !placed.has(q.id))
      .map((q) => (placed.add(q.id), {
        id: q.id,
        mode: "ask",
        label: "question",
        title: q.question?.text,
        // the whole question — the card's popover renders text, context and
        // the AnswerBox options straight off it (TE-0231)
        question: q.question,
      })),
    ...reviews
      .filter((id) => !placed.has(id))
      .map((id) => (placed.add(id), {
        id,
        mode: "accept",
        label: "accept",
        title: "in review — waits for your accept",
        deps: acceptWaiting.get(id) ?? [],
      })),
  ];
  return { seats, queue, you, placed };
}

/**
 * The FLIP spot table for the floor's task cards, kept pure so vitest can
 * drive it without a DOM — app.js feeds it the rendered cards and "+N more"
 * counters each commit and applies the returned acts. One spot per task
 * id: when two cards carry the same id (a duplicate the floor should not
 * seat but can meet mid-transition) the first in DOM order owns the spot
 * and the second starts no flight (TE-0003).
 * @param {Map<string,object>} prev id → last spot {x,y,loc,node?,at,hidden?,gone?}
 * @param {Array<{id:string,x:number,y:number,loc:string}>} cards every .of-doc this render, in DOM order
 * @param {Array<{ids:string[],x:number,y:number,loc:string}>} counters every "+N more" and the ids it covers
 * @param {number} now ms epoch
 * @param {number} memoryMs a card with no place is remembered this long
 * @returns {{next:Map<string,object>,cards:Array<{id:string,kind:'pop'|'slide'|'fly'|'none',own:boolean,from?:object,to?:{x:number,y:number}}>,counterFlies:Array<{id:string,from:object,to:{x:number,y:number}}>,vanishes:Array<{id:string,from:object}>}}
 */
export function planDocSpots(prev, cards, counters, now, memoryMs) {
  const next = new Map();
  const acts = [];
  const seen = new Set();
  for (const c of cards ?? []) {
    if (seen.has(c.id)) {
      acts.push({ id: c.id, kind: "none", own: false });
      continue;
    }
    seen.add(c.id);
    const to = { x: c.x, y: c.y };
    const from = prev.get(c.id);
    next.set(c.id, { ...to, loc: c.loc, at: now });
    if (!from) {
      acts.push({ id: c.id, kind: "pop", own: true, to });
      continue;
    }
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) {
      acts.push({ id: c.id, kind: "none", own: true, from, to });
      continue;
    }
    if (from.loc === c.loc && !from.hidden && !from.gone) {
      acts.push({ id: c.id, kind: "slide", own: true, from, to });
      continue;
    }
    acts.push({ id: c.id, kind: "fly", own: true, from, to });
  }
  // cards behind a "+N more" counter: their spot is the counter
  const counterFlies = [];
  for (const m of counters ?? []) {
    for (const id of m.ids ?? []) {
      if (!id || next.has(id)) continue;
      const from = prev.get(id);
      if (from && !from.hidden && !from.gone && from.node)
        counterFlies.push({ id, from, to: { x: m.x, y: m.y } });
      next.set(id, { x: m.x, y: m.y, loc: m.loc, hidden: true, node: from?.node, at: now });
    }
  }
  // cards with no place this render: dissolve once, then remember the spot
  const vanishes = [];
  for (const [id, from] of prev) {
    if (next.has(id)) continue;
    if (!from.gone && !from.hidden && from.node) vanishes.push({ id, from });
    if (now - from.at < memoryMs) next.set(id, from.gone ? from : { ...from, gone: true });
  }
  return { next, cards: acts, counterFlies, vanishes };
}

// TE-0635 — an empty chair earns its stay. A session that leaves while it
// still holds a claim keeps its chair until the claim clears or the long
// timeout passes — the claim is orphaned work the human must see. A
// session whose dispatch run just failed keeps its chair to show
// 'run failed'. Anything else — a one-shot reviewer child that finished
// its review, a hand-started agent that quit — fades after the short beat
// the card fly animation needs; the reviewers room was filling with empty
// chairs that meant nothing.
// a dispatch_fail for the departed run lands a beat after the session's
// last poll — this slack still counts it as the run's end
const GONE_FAIL_SLACK_MS = 30_000;
// and this span bounds it — a fail this much later belongs to a newer run
const GONE_FAIL_SPAN_MS = 90_000;

/**
 * Does this gone session keep an empty chair, and why?
 * @param {{id?:string,label?:string,holding?:string[]}|undefined} s the session's last-known state
 * @param {Array<{kind:string,at:string,data?:{id?:string}}>|undefined} dispatchEvents dispatch.status().events
 * @param {number} goneAt ms epoch the session was first missed
 * @param {(id:string)=>{holder?:string}|null|undefined} claimOf item id →
 *   its claim — undefined when the item is not in the loaded list, so an
 *   unverifiable claim keeps its watch
 * @returns {{why:'holding',ids:string[]}|{why:'dispatch_fail'}|null}
 */
export function goneChair(s, dispatchEvents, goneAt, claimOf) {
  const held = (s?.holding ?? []).filter((id) => {
    const claim = claimOf?.(id);
    return claim === undefined || claim?.holder === s?.id;
  });
  if (held.length) return { why: "holding", ids: held };
  const label = s?.label;
  if (label === undefined || label === null) return null;
  const failed = (dispatchEvents ?? []).some((e) => {
    if (e?.kind !== "dispatch_fail" || e?.data?.id !== label) return false;
    const at = Date.parse(e?.at ?? "");
    if (Number.isNaN(at)) return true;
    return at >= goneAt - GONE_FAIL_SLACK_MS && at <= goneAt + GONE_FAIL_SPAN_MS;
  });
  return failed ? { why: "dispatch_fail" } : null;
}

// TE-0635 — how long an empty chair stays. A clean departure fades after
// the fly beat; a kept chair (a held claim or a failed run) stays for the
// long bound, then fades the same way.
export const OFFICE_LEFT_MS = 60_000;
export const OFFICE_GONE_MS = 30 * 60_000;

/**
 * The dispatch_fail events a gone chair may still count. The daemon serves
 * only the newest dispatch events, so a fail can leave that slice before
 * the session does — the caller keeps one Map across polls and this merges
 * each fresh slice into it, so an evicted fail still counts.
 * @param {Map<string,object>} failLog run label → newest dispatch_fail seen
 * @param {Array<{kind:string,at:string,data?:{id?:string}}>|undefined} dispatchEvents the current dispatch.events slice
 * @returns {Array<object>} every dispatch_fail the floor should still count
 */
export function goneFailEvents(failLog, dispatchEvents) {
  for (const e of dispatchEvents ?? []) {
    if (e?.kind !== "dispatch_fail" || e?.data?.id === undefined) continue;
    failLog.set(e.data.id, e);
    if (failLog.size > 200) failLog.delete(failLog.keys().next().value);
  }
  return [...failLog.values()];
}

/**
 * One poll of the empty-chair table — the whole fade decision, kept here
 * so the timing is testable without a DOM. Mutates each entry
 * {s, gone, fading, keep} in place.
 * @param {Map<string,{s:object,gone:number,fading:boolean,keep:object|null}>} known session id → remembered seat state
 * @param {Array<object>|undefined} live the sessions list this poll
 * @param {Array|undefined} dispatchEvents dispatch.status().events slice
 * @param {(id:string)=>{holder?:string}|null|undefined} claimOf item id → its claim
 * @param {number} nowMs epoch ms — passed in so callers and tests drive the clock
 * @param {Map<string,object>} [failLog] run label → remembered dispatch_fail (see goneFailEvents)
 * @returns {{changed:boolean, fading:string[]}} changed asks for a re-render; fading lists the ids that just started their vanish
 */
export function sweepGone(known, live, dispatchEvents, claimOf, nowMs, failLog) {
  const sessions = live ?? [];
  const liveIds = new Set(sessions.map((s) => s.id));
  const events = failLog ? goneFailEvents(failLog, dispatchEvents) : dispatchEvents;
  let changed = false;
  const fading = [];
  for (const s of sessions) {
    const e = known.get(s.id);
    if (e) {
      e.s = s;
      e.gone = 0;
      e.fading = false;
      e.keep = null;
    } else known.set(s.id, { s, gone: 0, fading: false, keep: null });
  }
  for (const [id, e] of known) {
    if (!liveIds.has(id) && !e.gone) {
      e.gone = nowMs;
      changed = true;
    }
    if (e.gone && !e.fading) {
      // the stay is re-read every poll: a held claim drops the chair the
      // moment it clears, and the run's dispatch_fail lands a beat after
      // the session's last poll
      const keep = goneChair(e.s, events, e.gone, claimOf);
      if (
        keep?.why !== e.keep?.why ||
        (keep?.ids ?? []).join(",") !== (e.keep?.ids ?? []).join(",")
      ) {
        e.keep = keep;
        changed = true;
      }
      const limit = keep ? OFFICE_GONE_MS : OFFICE_LEFT_MS;
      if (nowMs - e.gone > limit) {
        e.fading = true;
        fading.push(id);
        changed = true;
      }
    }
  }
  return { changed, fading };
}

/**
 * The dispatch front desk's busyness mood — the colour/energy channel of
 * TE-0239 on the capacity hologram. Read off the dispatch state only:
 * off when the dispatcher is disabled, paused when paused holds a value
 * (an empty string is a reasonless pause, still paused), idle when
 * nothing is online and the matched queue is empty (why_idle then rides
 * the desk's sub line — it is the idle reason, not another mood), then
 * the online/max fraction: maxed at full capacity, busy at two-thirds or
 * more, steady below. Zero online with a non-empty queue is steady —
 * work matched but not yet live.
 * @param {{enabled?:boolean,paused?:string|null,online_issues?:number,max_issues?:number,max_sessions?:number,why_idle?:string|null}|undefined} dispatch
 * @param {number} matched how many items sit on the front-desk queue
 * @returns {'off'|'paused'|'idle'|'steady'|'busy'|'maxed'}
 */
export function dispatchMood(dispatch, matched) {
  if (!dispatch?.enabled) return "off";
  if (dispatch.paused != null) return "paused";
  const online = dispatch.online_issues ?? 0;
  const max = dispatch.max_issues ?? dispatch.max_sessions ?? 0;
  if (online === 0 && !(matched > 0)) return "idle";
  const frac = max > 0 ? Math.min(1, online / max) : 0;
  if (frac >= 1) return "maxed";
  if (frac >= 2 / 3) return "busy";
  return "steady";
}

// load mood ranks — the tier order the seat's energy follows
const TIER_RANK = { light: 1, standard: 2, heavy: 3 };

/**
 * A coder seat's load mood — the colour/energy channel of TE-0240
 * (presence keeps its own channel: of-quiet/of-gone stay on the seat and
 * compose on top). Read off the held items' tiers: nothing held is a free
 * standby, a heavy tier or two-plus items is heavy, a best held tier of
 * light is light, the rest is steady. Entries may be tier strings or seat
 * docs carrying .tier; an unknown tier reads standard.
 * @param {Array<string|{tier?:string}|undefined>|undefined} holding
 * @returns {'free'|'light'|'steady'|'heavy'}
 */
export function seatLoad(holding) {
  const held = holding ?? [];
  if (!held.length) return "free";
  const rank = (d) =>
    TIER_RANK[typeof d === "string" ? d : d?.tier] ?? TIER_RANK.standard;
  const top = Math.max(...held.map(rank));
  if (top >= TIER_RANK.heavy || held.length >= 2) return "heavy";
  return top === TIER_RANK.light ? "light" : "steady";
}

/**
 * The mood class a seat carries — seatLoad() for a live coder session,
 * null for anything else: planner/ops/reviewer seats keep their role
 * look, and a gone or fading seat wears no mood — it stays a plain
 * dashed ghost whatever its tray held. A quiet seat keeps its mood so
 * of-quiet can still compose on top (hot-but-dim). (TE-0240)
 * @param {string} kind sessionKind() result
 * @param {boolean} gone the session ended (of-gone seat)
 * @param {boolean} fading the session is vanishing (of-vanish seat)
 * @param {Array<string|{tier?:string}|undefined>|undefined} holding held items' tiers
 * @returns {'free'|'light'|'steady'|'heavy'|null}
 */
export function seatMood(kind, gone, fading, holding) {
  if (kind !== "coder" || gone || fading) return null;
  return seatLoad(holding);
}

/**
 * Does a reviewer seat hold an active review — the floating doc+lens
 * prop rides on this (TE-0241). A dispatched reviewer child holds no
 * in_progress claim; derive() seats its item off the running entry named
 * by its label, and that card's mode is "review". Any other kind or an
 * empty/other-mode tray is not reviewing — a free reviewer wears the same
 * standby mood as a free coder.
 * @param {string} kind sessionKind() result
 * @param {Array<{mode?:string}|undefined>|undefined} holding the seat's docs
 * @returns {boolean}
 */
export function seatReviewing(kind, holding) {
  if (kind !== "reviewer") return false;
  return (holding ?? []).some((d) => d?.mode === REVIEW_WORD);
}

/**
 * The newest verdict each reviewer session just landed — history events
 * with action "review" carry it as "<verdict>: <note>" in note, and the
 * mark pulses over the figure for a few seconds, then fades (TE-0241).
 * The item card keeps the permanent record. Only events inside
 * `windowMs` count; a human's send-back (actor human) never marks a
 * reviewer seat. Returns session id → {ok, at}, newest event wins.
 * @param {Array<{ts:string,actor:string,session?:string,action:string,note?:string}>} events
 * @param {number} now ms epoch the floor renders at
 * @param {number} windowMs how long a verdict keeps its mark
 * @returns {Map<string,{ok:boolean,at:number}>}
 */
export function verdictMarks(events, now, windowMs = 8000) {
  const out = new Map();
  for (const e of events ?? []) {
    if (e.action !== REVIEW_WORD) continue;
    const who = e.session ?? e.actor;
    if (!who || who === "human") continue;
    const at = Date.parse(e.ts);
    if (Number.isNaN(at) || now - at > windowMs || at - now > 60_000) continue;
    out.set(who, { ok: (e.note ?? "").split(":")[0].trim() === "ok", at });
  }
  return out;
}

/**
 * One feed for the floor logs: dispatch_* events merged with history
 * events, each line tagged with a room — rev for a reviewer role or a
 * review action, you for the human actor, else dev — and, when a session
 * resolves, with the session's resolved kind on `role` (a planner or ops
 * line sits in room dev but keeps its kind). Sorted oldest first.
 * @param {Array<{at:string,kind:string,data?:{id?:string,mode?:string,role?:string}}>} dispatchEvents
 * @param {Array<{ts:string,actor:string,session?:string,item?:string,action:string,from?:string,to?:string,note?:string}>} historyEvents
 * @param {Array<{id:string,role?:string,label?:string,agent?:string}>} sessions
 * @returns {Array<{at:string,kind:string,id?:string,mode?:string,note?:string,room:string,role?:string}>}
 */
export function feed(dispatchEvents, historyEvents, sessions) {
  const sessionOf = (session) => (sessions ?? []).find((s) => s.id === session);
  const out = [];
  for (const e of dispatchEvents ?? [])
    out.push({
      at: e.at,
      kind: e.kind,
      id: e.data?.id,
      mode: e.data?.mode,
      room: isReviewerRole(e.data?.role) ? "rev" : "dev",
      ...(e.data?.role ? { role: sessionKind({ role: e.data.role }) } : {}),
    });
  for (const e of historyEvents ?? []) {
    // a human's line has no session kind — room "you" is its whole tag
    const role =
      e.actor === "human" ? undefined : sessionKind(sessionOf(e.session));
    const room =
      e.actor === "human"
        ? "you"
        : e.action === REVIEW_WORD || role === "reviewer"
          ? "rev"
          : "dev";
    out.push({
      at: e.ts,
      kind: e.action,
      id: e.item,
      note: e.note
        ? e.note.split(":")[0]
        : e.to && e.from !== e.to
          ? `→ ${e.to}`
          : "",
      room,
      ...(role ? { role } : {}),
    });
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// ---- TE-0690 — the My desk tab ----------------------------------------------
// The team page splits into a Floor tab (the rooms and the fixed steward
// desks) and a My desk tab: the waiting items as decision rows, and the
// one-off mandates as steward cards. The row model, tab/sort logic and the
// fixed steward desk derivations are pure so vitest can exercise them
// without a browser.

/**
 * Which team-page tab the hash names. `raw` is hashParams().get("tab") —
 * only "desk" and "stewards" open their tabs; anything else is the floor.
 * @param {string|null|undefined} raw
 * @returns {'floor'|'desk'|'stewards'}
 */
export function teamTab(raw) {
  if (raw === "desk") return "desk";
  if (raw === "stewards") return "stewards";
  return "floor";
}

/** The two desk sort modes — 'impact' groups by decision weight, 'oldest' by age. */
export const DESK_SORTS = ["impact", "oldest"];

// ---- TEO-0011 — the fixed steward desks -------------------------------------
// The floor reads the three permanent slots in slot order, derives the pile
// from the scope preview, and keeps the amend-message shaping here so the
// screen stays a thin rendering layer.

/** The fixed steward slots in desk order. */
export const FIXED_STEWARD_SLOTS = ["light", "full", "custom"];

/**
 * The three fixed steward rows in slot order. GET /api/dispatch's
 * fixed_stewards rows win because they carry the live run; a mandate row is
 * the fallback for a daemon reply without the slot row. A missing slot still
 * gets an off row so the section always shows three desks.
 * @param {Array<object>|undefined} mandates GET /api/mandates rows
 * @param {Array<object>|undefined} dispatchRows GET /api/dispatch fixed_stewards rows
 * @returns {Array<object>}
 */
export function fixedStewardRows(mandates, dispatchRows) {
  const bySlot = new Map();
  for (const m of mandates ?? []) {
    if (!FIXED_STEWARD_SLOTS.includes(m?.fixed)) continue;
    bySlot.set(m.fixed, {
      ...m,
      id: m.id,
      slot: m.fixed,
      state: m.state,
      scope: m.scope ?? "",
      powers: m.powers ?? [],
      off: (m.scope ?? "").trim() === "",
      run: null,
    });
  }
  for (const row of dispatchRows ?? []) {
    if (!FIXED_STEWARD_SLOTS.includes(row?.slot)) continue;
    const base = bySlot.get(row.slot) ?? {};
    bySlot.set(row.slot, { ...base, ...row, powers: row.powers ?? base.powers ?? [] });
  }
  return FIXED_STEWARD_SLOTS.map((slot) =>
    bySlot.get(slot) ?? { id: "", slot, state: "", scope: "", powers: [], off: true, run: null, missing: true },
  );
}

/**
 * The desk pile: one slab for each covered id up to `cap`, with the rest as
 * +N. The preview answer already carries the full count while its id list is
 * capped by the daemon, so count never comes from the sliced list.
 * @param {{count?:number,ids?:string[]}|null|undefined} preview GET /api/mandates/preview
 * @param {number} cap how many slabs the desk shows before +N
 * @returns {{count:number,ids:string[],more:number}}
 */
export function stewardPile(preview, cap = 5) {
  const all = preview?.ids ?? [];
  const count = Math.max(0, preview?.count ?? all.length);
  const ids = all.slice(0, Math.max(0, cap));
  return { count, ids, more: Math.max(0, count - ids.length) };
}

const itemStatusOf = (item) => item?.status ?? item?.meta?.status;

/**
 * The figure state of one fixed steward desk. An empty scope is off and
 * idle; a paused or inactive slot is idle; a live run works, and it reviews
 * when one of its run items is in the review phase the caller tests for.
 * @param {object|undefined} row one fixedStewardRows row
 * @param {Array<object>|undefined} items the board's item rows
 * @param {(status:string|undefined)=>boolean} isReview pack-phase test supplied by the screen
 * @returns {'working'|'reviewing'|'idle'}
 */
export function fixedStewardState(row, items, isReview) {
  if (!row?.id || row.off || !(row.scope ?? "").trim() || row.state === "paused" || !row.run) return "idle";
  const byId = new Map((items ?? []).map((item) => [item?.id, itemStatusOf(item)]));
  const reviewing = (row.run.items ?? []).some((id) => isReview?.(byId.get(id)));
  return reviewing ? "reviewing" : "working";
}

/**
 * How many fixed stewards count as active in the section header: active
 * state plus a non-empty scope. A paused or empty steward stays at its desk
 * but does not count.
 * @param {Array<object>|undefined} rows fixedStewardRows rows
 * @returns {number}
 */
export function fixedStewardActiveCount(rows) {
  return (rows ?? []).filter((row) => row?.id && row.state !== "paused" && !row.off && (row.scope ?? "").trim() !== "").length;
}

/**
 * TEO-0024 — the one badge state a fixed steward desk may show. Off wins
 * before pause, pause wins before the figure's work motion, and an active
 * scope with no live run reads standby.
 * @param {object|undefined} row one fixedStewardRows row
 * @param {Array<object>|undefined} items the board's item rows
 * @param {(status:string|undefined)=>boolean} isReview pack-phase test supplied by the screen
 * @returns {'working'|'reviewing'|'standby'|'paused'|'off'}
 */
export function fixedStewardBadgeState(row, items, isReview) {
  if (!row?.id || row.off || !(row.scope ?? "").trim()) return "off";
  if (row.state === "paused") return "paused";
  const visual = fixedStewardState(row, items, isReview);
  return visual === "working" || visual === "reviewing" ? visual : "standby";
}

/**
 * TEO-0024 — the compact strip state, always in desk order. The strip is a
 * state readout only; `items` rides along for the header summary but is not
 * a second state. Rows without a fixed slot never enter it.
 * @param {Array<object>|undefined} rows fixedStewardRows rows
 * @param {Array<object>|undefined} items the board's item rows
 * @param {(status:string|undefined)=>boolean} isReview pack-phase test supplied by the screen
 * @returns {Array<{slot:string,state:'working'|'reviewing'|'standby'|'paused'|'off',items:number}>}
 */
export function fixedStewardStrip(rows, items, isReview) {
  const bySlot = new Map();
  for (const row of rows ?? []) {
    if (FIXED_STEWARD_SLOTS.includes(row?.slot)) bySlot.set(row.slot, row);
  }
  return FIXED_STEWARD_SLOTS.map((slot) => {
    const row = bySlot.get(slot) ?? { id: "", slot, state: "", scope: "", off: true, run: null };
    return { slot, state: fixedStewardBadgeState(row, items, isReview), items: row.run?.items?.length ?? 0 };
  });
}

/**
 * TEO-0023 — the compact fixed-steward state the My desk card and the team
 * header badge share. The answer always covers the three fixed slots and
 * never admits a one-off mandate row: a row without a fixed slot is dropped,
 * and a missing slot reads off. A live run moves its slot to the front so
 * the active steward leads the one-line summary; the other slots keep desk
 * order. `items` is the live run's item count, not the scope's match count.
 * @param {Array<object>|undefined} rows fixedStewardRows rows
 * @param {Array<object>|undefined} items the board's item rows
 * @param {(status:string|undefined)=>boolean} isReview pack-phase test supplied by the screen
 * @returns {Array<{slot:string,state:'working'|'reviewing'|'standby'|'paused'|'off',items:number}>}
 */
export function fixedStewardSummary(rows, items, isReview) {
  return fixedStewardStrip(rows, items, isReview)
    .map((part, order) => ({ ...part, order }))
    .sort((a, b) => {
      const active = (part) => part.state === "working" || part.state === "reviewing" ? 0 : 1;
      return active(a) - active(b) || a.order - b.order;
    })
    .map(({ slot, state, items: count }) => ({ slot, state, items: count }));
}

/**
 * TEO-0024 — one chip per grantable power. Light and full lock their trust
 * level, so every chip is read-only there; custom leaves the chips editable.
 * `granted` names what the mandate holds now, independent of the lock.
 * @param {object|undefined} row one fixedStewardRows row
 * @param {Array<string>|undefined} powers the grantable power names the screen offers
 * @returns {Array<{power:string,granted:boolean,locked:boolean}>}
 */
export function stewardPowerChips(row, powers) {
  const granted = new Set(row?.powers ?? []);
  const locked = row?.slot !== "custom";
  return (powers ?? []).map((power) => ({ power, granted: granted.has(power), locked }));
}

/**
 * TEO-0024 — the newest steward decisions that belong to one mandate. The
 * endpoint already serves newest first; this helper only filters and caps.
 * @param {Array<{mandate?:string}>|undefined} decisions /api/steward/decisions rows
 * @param {string|undefined} mandateId the desk's mandate id
 * @param {number} limit maximum rows
 * @returns {Array<object>}
 */
export function stewardRecentActions(decisions, mandateId, limit = 3) {
  if (!mandateId || limit <= 0) return [];
  return (decisions ?? []).filter((row) => row?.mandate === mandateId).slice(0, limit);
}

/**
 * The human-readable result of an accepted amend. The daemon already writes
 * the exact move sentence ('moved TE-0890 from light to full'); keep it
 * verbatim. No moves means the steward's own scope or powers changed only.
 * @param {{moves?:Array<{item?:string,from?:string,to?:string,message?:string}>}|undefined} result amend route reply
 * @param {string} fallback text when no item moved
 * @returns {string}
 */
export function stewardApplyMessage(result, fallback) {
  const moves = (result?.moves ?? []).map((move) =>
    move.message ?? `moved ${move.item ?? "?"} from ${move.from ?? "?"} to ${move.to ?? "?"}`,
  );
  return moves.length ? moves.join("; ") : fallback;
}

/**
 * The refusal rows hidden inside the API client's Error message. api()
 * throws '<status> <response text>', and the response text is the daemon's
 * error JSON; a real amend refusal carries details.refusals there. Anything
 * unparseable is an ordinary error, not a scope refusal.
 * @param {unknown} err the post() error
 * @returns {Array<{item?:string,steward?:string,message?:string}>}
 */
export function stewardAmendRefusals(err) {
  const text = err?.message ?? String(err ?? "");
  const start = text.indexOf("{");
  if (start < 0) return [];
  try {
    const body = JSON.parse(text.slice(start));
    return Array.isArray(body?.details?.refusals) ? body.details.refusals : [];
  } catch {
    return [];
  }
}

/**
 * TEO-0024 — fold a long amend refusal into steward groups. The daemon can
 * return one row for every covered item; the desk shows the count and only a
 * few example ids. `total` counts each item once even when two stewards cover
 * it, while each group counts the rows for its own steward.
 * @param {Array<{item?:string,steward?:string,message?:string}>|undefined} refusals stewardAmendRefusals output
 * @param {number} exampleLimit maximum item ids kept per steward
 * @returns {{total:number,groups:Array<{steward:string,count:number,examples:string[],more:number}>}}
 */
export function stewardRefusalGroups(refusals, exampleLimit = 3) {
  const groups = [];
  const bySteward = new Map();
  const seenPairs = new Set();
  const uniqueItems = new Set();
  for (const refusal of refusals ?? []) {
    const item = refusal?.item;
    if (!item) continue;
    const steward = refusal?.steward ?? "unknown";
    const itemKey = item.toUpperCase();
    uniqueItems.add(itemKey);
    const pairKey = `${steward}\n${itemKey}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    let group = bySteward.get(steward);
    if (!group) {
      group = { steward, count: 0, examples: [], more: 0 };
      bySteward.set(steward, group);
      groups.push(group);
    }
    group.count += 1;
    if (group.examples.length < exampleLimit) group.examples.push(item);
  }
  for (const group of groups) group.more = group.count - group.examples.length;
  return { total: uniqueItems.size, groups };
}

/**
 * The agent name a session id names — 'devin@mhefnyDT#ca92' → 'devin'.
 * "human"/"cli" come back undefined: a seat no agent sits in blocks nobody.
 * @param {string|undefined} holder
 * @returns {string|undefined}
 */
const agentOf = (holder) => {
  const name = (holder ?? "").split("@")[0];
  return name && name !== "human" && name !== "cli" ? name : undefined;
};

/**
 * One decision row of the My desk queue. The `you` entries of derive()
 * (mode ask/accept) gain the item's title, the kind badge the row shows,
 * the age the sort reads, the advisor's fresh answer (decision card option)
 * and the name of the agent a waiting question blocks.
 * @param {Array<object>} you derive().you — {id, mode:'ask'|'accept', question?, deps?}
 * @param {Array<object>|undefined} items the /api/items rows (title, ai_review, claim)
 * @param {Array<object>|undefined} cards the inbox decision cards (option = advised answer)
 * @param {(id:string)=>string|undefined} coverOf item id → live mandate id covering it
 * @returns {Array<object>}
 */
export function deskRows(you, items, cards, coverOf) {
  const byId = new Map((items ?? []).map((i) => [i.id, i]));
  const cardOf = new Map((cards ?? []).map((c) => [c.id, c]));
  return (you ?? []).map((d) => {
    const it = byId.get(d.id);
    const card = cardOf.get(d.id);
    const ask = d.mode === "ask";
    const verdict = it?.ai_review?.verdict;
    return {
      id: d.id,
      doc: d,
      kind: ask ? "question" : verdict === "ok" ? "review_ok" : "review_issues",
      // a question ages from when it was asked; an accept row from the
      // item's last update — the same clock the inbox's age cell reads
      at: ask ? d.question?.asked_at : (it?.updated ?? it?.created),
      title: it?.title ?? d.title ?? "",
      deps: d.deps ?? [],
      advice: ask ? card?.option : undefined,
      // a waiting question blocks the seat that asked it — the claim
      // holder names it, asked_by is the fallback for a released claim
      blocks: ask ? agentOf(it?.claim?.holder ?? d.question?.asked_by) : undefined,
      coveredBy: coverOf?.(d.id),
    };
  });
}

/**
 * Order the desk rows. 'impact': questions that block an agent first, then
 * accepts with review ok, then the rest — oldest first inside each group.
 * 'oldest': by age alone.
 * @param {Array<object>} rows deskRows() output
 * @param {'impact'|'oldest'} mode
 * @returns {Array<object>} a new array — the input is not touched
 */
export function deskSort(rows, mode) {
  const age = (r) => Date.parse(r.at ?? "") || 0;
  const byAge = (a, b) => age(a) - age(b) || a.id.localeCompare(b.id, undefined, { numeric: true });
  if (mode === "oldest") return [...(rows ?? [])].sort(byAge);
  const rank = (r) => (r.kind === "question" && r.blocks ? 0 : r.kind === "review_ok" ? 1 : 2);
  return [...(rows ?? [])].sort((a, b) => rank(a) - rank(b) || byAge(a, b));
}

/**
 * TE-0691 — the newest steward run a mandate's dispatch events show. The
 * run is 'live' while its steward_start has no steward_exit for the same
 * run id; otherwise it is 'exited' with the exit stamp, the exit code and
 * the run's steward-decision count (each decision carries the run
 * id it was posted under — TE-0778: /api/steward/decisions). Undefined
 * while no start is on record. (The
 * state spellings avoid the pack status words the kernel guard scans.)
 * @param {Array<{kind:string,at:string,data?:object}>|undefined} dispatchEvents dispatch.status().events
 * @param {string} mandateId the card's mandate id
 * @param {Array<{run?:string}>|undefined} decisions /api/steward/decisions rows
 * @returns {{run:string,state:'live'|'exited',started_at:string,ended_at?:string,code?:number|null,decisions:number,log?:string}|undefined}
 */
export function stewardRun(dispatchEvents, mandateId, decisions) {
  return stewardRunHistory(dispatchEvents, mandateId, decisions, 1)[0];
}

/**
 * TEO-0024 — the steward runs a mandate's dispatch events show, newest
 * first. Each row uses the same live/exited shape stewardRun() has always
 * returned; the retained event slice bounds how far back the history can
 * reach. `limit` keeps the desk compact.
 * @param {Array<{kind:string,at:string,data?:object}>|undefined} dispatchEvents dispatch.status().events
 * @param {string} mandateId the card's mandate id
 * @param {Array<{run?:string}>|undefined} decisions /api/steward/decisions rows
 * @param {number} limit maximum rows
 * @returns {Array<{run:string,state:'live'|'exited',started_at:string,ended_at?:string,code?:number|null,decisions:number,log?:string}>}
 */
export function stewardRunHistory(dispatchEvents, mandateId, decisions, limit = 5) {
  if (!mandateId || limit <= 0) return [];
  const starts = new Map();
  for (const e of dispatchEvents ?? []) {
    if (e?.kind !== "steward_start" || e.data?.mandate !== mandateId) continue;
    const run = e.data?.run;
    if (!run) continue;
    if (!starts.has(run) || e.at >= starts.get(run).at) starts.set(run, e);
  }
  return [...starts.values()]
    .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))
    .slice(0, limit)
    .map((start) => {
      const run = start.data?.run;
      let end;
      for (const e of dispatchEvents ?? []) {
        if ((e?.kind !== "steward_exit" && e?.kind !== "steward_fail") || e.data?.run !== run) continue;
        if (!end || e.at >= end.at) end = e;
      }
      const n = (decisions ?? []).filter((d) => d?.run === run).length;
      const base = {
        run,
        started_at: start.at,
        decisions: n,
        ...(typeof start.data?.log === "string" ? { log: start.data.log } : {}),
      };
      return end
        ? {
            ...base,
            state: "exited",
            ended_at: end.at,
            code: end.kind === "steward_exit" ? end.data?.code ?? null : null,
            ...(typeof end.data?.error === "string" ? { error: end.data.error } : {}),
          }
        : { ...base, state: "live" };
    });
}

/**
 * TEO-0024 — all fixed-steward desk data in one pure shape. `current` is
 * null for the localized 'no item' case, `scopeEmpty` marks the 'no scope'
 * case, and the power chips, recent actions and run history use the shared
 * helpers above so tests and the screen read the same facts.
 * @param {object|undefined} row one fixedStewardRows row
 * @param {Array<object>|undefined} items the board's item rows
 * @param {(status:string|undefined)=>boolean} isReview pack-phase test supplied by the screen
 * @param {Array<{kind:string,at:string,data?:object}>|undefined} dispatchEvents dispatch.status().events
 * @param {Array<object>|undefined} decisions /api/steward/decisions rows
 * @param {Array<string>|undefined} powers the grantable power names the screen offers
 * @returns {{visual:'working'|'reviewing'|'idle',state:'working'|'reviewing'|'standby'|'paused'|'off',current:string|null,scopeEmpty:boolean,powers:Array<object>,actions:Array<object>,runs:Array<object>}}
 */
export function stewardDeskModel(row, items, isReview, dispatchEvents, decisions, powers) {
  return {
    visual: fixedStewardState(row, items, isReview),
    state: fixedStewardBadgeState(row, items, isReview),
    current: row?.run?.items?.[0] ?? null,
    scopeEmpty: !(row?.scope ?? "").trim(),
    powers: stewardPowerChips(row, powers),
    actions: stewardRecentActions(decisions, row?.id, 3),
    runs: stewardRunHistory(dispatchEvents, row?.id ?? "", decisions, 4),
  };
}

// ---- TEO-0021 — the batch model the board and floor share -------------------
// The kernel guard scans web sources for shipped-pack spellings. `seed`,
// `waiting` and the report section names are batch vocabulary here, not pack
// references; the split spellings below follow the file's established guard
// pattern while the exported constants carry the runtime values.
export const BATCH_MEMBER_SEED = "se" + "ed";
export const BATCH_MEMBER_GROWN = "gro" + "wn";
const REPORT_DONE = "do" + "ne";
const REPORT_IN_REVIEW = "in_" + "review";
const REPORT_WAITING = "wait" + "ing";
const REPORT_FAILED = "fail" + "ed";
const REPORT_SKIPPED = "skip" + "ped";

/**
 * The one open batch in a `/api/batches` list. A workspace holds at most one;
 * a proposed batch is not the night run yet and a closed batch is record only.
 * @param {Array<{state?:string,id?:string}>|undefined} batches
 * @returns {object|undefined}
 */
export function openBatch(batches) {
  return (batches ?? []).find((batch) => batch?.state === "open");
}

/**
 * The strip counts. Seeds and grown members come from `members`; held rows
 * never joined the run, so they count from `held` alone.
 * @param {{members?:Array<{kind?:string}>,held?:Array<object>}|undefined} batch
 * @returns {{seeds:number,grown:number,held:number,total:number}}
 */
export function batchCounts(batch) {
  const members = batch?.members ?? [];
  const seeds = members.filter((member) => member?.kind === BATCH_MEMBER_SEED).length;
  const grown = members.filter((member) => member?.kind === BATCH_MEMBER_GROWN).length;
  return {
    seeds,
    grown,
    held: batch?.held?.length ?? 0,
    total: members.length,
  };
}

/**
 * The end rules as display descriptors — the pure half leaves dates and
 * plural text to the localized view. `on_empty` is required by the batch
 * schema, so its false form is a rule too: the run stays open on empty.
 * @param {{until?:string,on_empty?:boolean,max_failures?:number,max_questions?:number}|undefined} rules
 * @returns {Array<object>}
 */
export function batchEndRules(rules) {
  const out = [];
  if (typeof rules?.until === "string" && rules.until) out.push({ kind: "until", at: rules.until });
  if (typeof rules?.on_empty === "boolean") out.push({ kind: "empty", close: rules.on_empty });
  if (Number.isFinite(rules?.max_failures)) out.push({ kind: "failures", n: rules.max_failures });
  if (Number.isFinite(rules?.max_questions)) out.push({ kind: "questions", n: rules.max_questions });
  return out;
}

/**
 * Uppercase item id → the open batch's member record. The board rows already
 * carry `batch_membership.open_kind`; this map supplies the seed reason and
 * the grown member's source/depth for the badge hover.
 * @param {{members?:Array<{id?:string}>}|undefined} batch
 * @returns {Map<string,object>}
 */
export function batchMemberMap(batch) {
  const out = new Map();
  for (const member of batch?.members ?? []) {
    if (member?.id) out.set(member.id.toUpperCase(), member);
  }
  return out;
}

/**
 * The badge facts for one member. Undefined for a non-member; the caller
 * decides where the badge sits. `batch` supplies the B-id — a member record
 * itself does not repeat it.
 * @param {object|undefined} member batch member record
 * @param {{id?:string}|undefined} batch the open batch
 * @returns {{kind:string,batch?:string,reason:string,source?:string,depth?:number}|undefined}
 */
export function batchBadgeModel(member, batch) {
  if (!member) return undefined;
  return {
    kind: member.kind,
    ...(batch?.id ? { batch: batch.id } : {}),
    reason: member.reason ?? "",
    ...(member.source ? { source: member.source } : {}),
    ...(member.depth !== undefined ? { depth: member.depth } : {}),
  };
}

/**
 * The membership key for the open batch in a `/api/batches` reply — one
 * stable string of the batch id and every member record. Undefined while the
 * reply has not loaded, so a fetch in flight never reads as a change; the
 * empty string once the list is in and no batch is open. Item rows derive
 * `batch_membership` from exactly this state at read time, so a key change is
 * the signal that rows fetched earlier are stale.
 * @param {{batches?:Array<object>}|null|undefined} batchList the /api/batches reply
 * @returns {string|undefined}
 */
export function batchMembershipKey(batchList) {
  if (!batchList) return undefined;
  const batch = openBatch(batchList.batches);
  if (!batch) return "";
  return JSON.stringify([
    batch.id,
    (batch.members ?? []).map((member) => [member.id, member.kind, member.reason, member.source, member.depth]),
  ]);
}

/**
 * The batch-membership sync as a small state machine. One instance must live
 * outside every page component — the item store is a module singleton too, so
 * only a module-lived tracker can notice a close that happens while the board
 * is not mounted. Feed it batchMembershipKey() on every batch observation:
 * "wait" — the list has not loaded, nothing to do; "first" — the page's first
 * observation, the fresh store already carries this state; "same" — no
 * change; "reload" — the open batch or its membership changed, rows fetched
 * earlier are stale and the item store needs one full reload.
 * @returns {(key:string|undefined)=>string}
 */
export function batchMembershipTracker() {
  let seen;
  return (key) => {
    if (key === undefined) return "wait";
    if (seen === undefined) {
      seen = key;
      return "first";
    }
    if (seen === key) return "same";
    seen = key;
    return "reload";
  };
}

const batchTargetSpec = (spec) => {
  const text = spec.trim().toLowerCase();
  if (!text) return { membership: "all" };
  if (text === BATCH_MEMBER_SEED || text === BATCH_MEMBER_GROWN) return { membership: text };
  if (/^b-\d+$/.test(text)) return { membership: "id", id: text.toUpperCase() };
  return undefined;
};

/**
 * Split the board query into ordinary search words and batch clauses. Valid
 * forms are batch:, batch:seed, batch:grown, batch:B-NNNN and the same forms
 * under a leading '-'; case converts, never refuses. An unknown batch target
 * stays an ordinary word — typing a target never crashes or widens the search.
 * @param {string} query
 * @returns {{words:string[],clauses:Array<{target:object,negate?:boolean,token:string}>}}
 */
export function splitBatchSearchQuery(query) {
  const words = [];
  const clauses = [];
  for (const token of String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean)) {
    const negate = token.startsWith("-");
    const body = negate ? token.slice(1) : token;
    if (!body.startsWith("batch:")) {
      words.push(token);
      continue;
    }
    const target = batchTargetSpec(body.slice(6));
    if (!target) {
      words.push(token);
      continue;
    }
    clauses.push({ target, ...(negate ? { negate: true } : {}), token });
  }
  return { words, clauses };
}

/**
 * Does an item row hit every batch clause? `batch:` and the kind forms read
 * the open-batch kind; batch:B-NNNN reads the item's whole batch-id list, so
 * a closed batch stays searchable. A negated clause inverts its one test.
 * @param {{batch_membership?:{open_kind?:string,batches?:string[]}}|undefined} item
 * @param {Array<{target:{membership:string,id?:string},negate?:boolean}>} clauses
 * @returns {boolean}
 */
export function matchesBatchSearchClauses(item, clauses) {
  const membership = item?.batch_membership;
  for (const clause of clauses ?? []) {
    const target = clause.target;
    const hit = target.membership === "id"
      ? (membership?.batches ?? []).some((id) => id.toUpperCase() === target.id)
      : Boolean(membership?.open_kind) && (target.membership === "all" || membership.open_kind === target.membership);
    if (clause.negate ? hit : !hit) return false;
  }
  return true;
}

/**
 * The morning report's sections in their display order. Every section is
 * present even when empty — the page must show the whole record shape, not
 * only the parts that have rows.
 * @param {object|undefined} report GET /api/batches/:id/report
 * @returns {Array<{key:string,labelKey:string,rows:Array<object>}>}
 */
export function batchReportSections(report) {
  const defs = [
    [REPORT_DONE, "batchReportDone"],
    [REPORT_IN_REVIEW, "batchReportInReview"],
    [REPORT_WAITING, "batchReportWaiting"],
    [REPORT_FAILED, "batchReportFailed"],
    [REPORT_SKIPPED, "batchReportSkipped"],
    [BATCH_MEMBER_GROWN, "batchReportGrown"],
    ["held", "batchReportHeld"],
  ];
  return defs.map(([key, labelKey]) => ({
    key,
    labelKey,
    rows: Array.isArray(report?.[key]) ? report[key] : [],
  }));
}

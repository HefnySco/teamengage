// TE-0576 / PS2 — the one search control and the one query grammar.
// SmartSearch owns the input, the @agent / #domain / is:flag suggestion
// dropdown, Esc (first closes the dropdown, second clears) and Enter
// (applies the highlighted suggestion, else calls onEnter for the page's
// single direct hit). storageKey persists the query per page in
// sessionStorage. matchSearch is the single grammar every page shares —
// plain words hit the haystack, @holder narrows the claim, #domain and
// is:flag/in:<plan> are grammar words; each surface passes its haystack
// (itemHay for items, rowHay for view rows) through ctx.hay.
// Import-safe in node tests like the rest of the kit — no app.js import.
import { useState } from "preact/hooks";
import { html } from "./html.js";
import { t } from "../i18n.js";
import * as pack from "../pack.js";
import { domainColors, fallbackColor } from "./domains.js";
import { PageToolbar, SearchBox } from "../page-tools.js";

// ---- session memory ---------------------------------------------------------

export const loadSearch = (key) => {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
};
export const saveSearch = (key, q) => {
  try {
    sessionStorage.setItem(key, q);
  } catch {
    /* storage blocked — search just isn't remembered */
  }
};

// ---- query grammar ----------------------------------------------------------

/** The query as lowercase words — accepts a raw string or a pre-split word list. */
export const queryWords = (query) => {
  const raw = Array.isArray(query) ? query.join(" ") : String(query ?? "");
  return raw.toLowerCase().split(/\s+/).filter(Boolean);
};

/** The haystack an item search covers — id, title, project, source path and the domain tags. */
export const itemHay = (i) =>
  [i.id, i.title, i.project, i.legacy_id, i.source, ...(i.domains ?? []).map((d) => `#${d} ${d}`)]
    .filter(Boolean)
    .join(" ");

const STALE_MS = 24 * 3600 * 1000;
const phaseIndex = (row) => {
  const phases = pack.primaryPack()?.phases ?? [];
  // TE-0656 / D-0044: a row with a derived status answers is:<phase>
  // from the derived name — the stored phase no longer speaks for it
  const st = row.derived_status
    ? pack.phaseOf(row.derived_status)
    : row.phase ?? pack.phaseOf(row.status);
  return phases.indexOf(st);
};
const staleClaim = (claim, staleMs) =>
  !claim?.conflicted &&
  Date.now() - Date.parse(claim?.last_seen ?? claim?.claimed_at ?? "") > staleMs;

/** is:stuck — open work past max attempts, on a pausing status, or a stale claim. */
const isStuckRow = (row, ctx = {}) =>
  Boolean(
    !pack.isTerminal(row.status) &&
      !row.archived &&
      ((ctx.maxAttempts !== undefined && (row.attempts ?? 0) >= ctx.maxAttempts) ||
        pack.flagOf(row.status) === "pauses" ||
        (row.claim && staleClaim(row.claim, ctx.staleMs ?? STALE_MS))),
  );

/* is:problems (TE-0622 / PG5) — a row matches when it has open problems
 * (plan_problems.open > 0, the same set the problems chip counts) or is
 * itself an open problem item: a problem-flagged type or a domain named
 * after one, sitting off the pack's done and closed phases. */
const hasOpenProblems = (r) => (r.plan_problems?.open ?? r.problems?.open ?? 0) > 0;
const isProblemRow = (r) =>
  pack.typeFlag(r.type, "problem") ||
  (r.domains ?? []).some((d) => pack.typeFlag(d, "problem"));
const problemRowOpen = (r) => {
  const phases = pack.phaseMap();
  const phase = r.phase ?? pack.phaseOf(r.status);
  return (
    (phases.done === undefined || phase !== phases.done) &&
    (phases.closed === undefined || phase !== phases.closed)
  );
};

/**
 * The one is:flag table — name → [dropdown description, row predicate].
 * The union of what the board and the generic views knew: starred, claim
 * state, blocked/paused, the AI review marks, the container/source kinds,
 * idea/feature kinds, stuck, and the done/closed phase names. An unknown
 * flag stays ignored like the old grammar. Returned as a literal so the
 * kernel guard sees no extracted pack-word keys.
 */
export const searchFlags = () => {
  const tids = pack.primaryIds("types");
  const phases = pack.primaryPack()?.phases ?? [];
  const donePhase = phases[4];
  const closedPhase = phases[5];
  return {
    starred: ["only starred cards", (r) => Boolean(r.star_color || r.starred)],
    claimed: ["an agent holds a claim", (r) => Boolean(r.claim)],
    unclaimed: ["nobody holds it", (r) => !r.claim],
    blocked: ["waiting on dependencies", (r) => Boolean(r.blocked)],
    paused: ["paused", (r) => Boolean(r.paused)],
    "ai-ok": ["AI review approved", (r) => r.ai_review?.verdict === "ok"],
    "ai-flagged": ["AI review flagged issues", (r) => Boolean(r.ai_review) && r.ai_review.verdict !== "ok"],
    plan: [`${pack.typeLabel(tids.epic) || "plan"} — a plan with parts`, (r) => pack.typeFlag(r.type, "container")],
    idea: [`${pack.typeLabel(tids.idea)} — a source document, never claimed`, (r) => pack.kindIs(r.type, tids.idea)],
    feature: [`${pack.typeLabel(tids.feature)} — a delivery grouping, never claimed`, (r) => pack.kindIs(r.type, tids.feature)],
    source: ["a source-type document", (r) => pack.typeFlag(r.type, "source")],
    stuck: ["at max attempts, on hold, or a stale claim", (r, ctx) => isStuckRow(r, ctx)],
    problems: [
      "plans with open problems, or open problem items",
      (r) => hasOpenProblems(r) || (isProblemRow(r) && problemRowOpen(r)),
    ],
    ...(donePhase ? { [donePhase]: [donePhase, (r) => phaseIndex(r) === 4] } : {}),
    ...(closedPhase ? { [closedPhase]: [closedPhase, (r) => phaseIndex(r) === 5] } : {}),
  };
};

/**
 * The one query grammar every page shares: every word must hit. A lone @
 * or # is not a filter; @holder narrows the claim (agent name, optional
 * @machine prefix); is:flag runs the shared flag tests; in:<id> keeps the
 * row inside that plan's subtree through ctx.byId; anything else is a
 * substring hit on ctx.hay(row) (itemHay when no hay is given). ctx also
 * carries {maxAttempts, staleMs} for is:stuck.
 */
export const matchSearch = (row, query, ctx = {}) => {
  const words = queryWords(query);
  if (!words.length) return true;
  const hay = String(ctx.hay ? ctx.hay(row) : itemHay(row)).toLowerCase();
  const holder = (row.claim?.holder ?? "").toLowerCase();
  const parentOf = (p) => (ctx.byId?.get ? ctx.byId.get(p) : ctx.byId?.[p]);
  return words.every((w) => {
    if (w === "@" || w === "#") return true;
    if (w[0] === "@") {
      // holders look like agent@machine#session — "@devin" is the agent devin only
      // (name boundary), "@devin@mhef" narrows by machine prefix
      const x = w.slice(1);
      return x.includes("@") ? holder.startsWith(x) : holder.startsWith(`${x}@`);
    }
    if (w.startsWith("is:")) return searchFlags()[w.slice(3)]?.[1](row, ctx) ?? true;
    if (w.startsWith("in:")) {
      // inside a plan's subtree — the plan itself and anything under it
      const want = w.slice(3).toUpperCase();
      if (row.id === want) return true;
      const seen = new Set([row.id]);
      let p = row.parent;
      while (p && !seen.has(p)) {
        if (p.toUpperCase() === want) return true;
        seen.add(p);
        p = parentOf(p)?.parent;
      }
      return false;
    }
    return hay.includes(w);
  });
};

/** matchSearch with the item haystack — the board, inbox, archive and advice pages' matcher. */
export const matchItem = (item, words, ctx = {}) => matchSearch(item, words, { ...ctx, hay: itemHay });

// ---- suggestion dropdown -----------------------------------------------------

// suggestion dropdown under a query box — the word being typed picks the
// list: @ → claim holders, # → domains, is: → flags. `pool` is the row set
// the page searches, so the counts beside each suggestion reflect what
// the search will hit.
export const searchSug = (q, pool) => {
  const items = pool ?? [];
  const agents = {};
  for (const i of items) {
    if (!i.claim) continue;
    const name = i.claim.holder.split("@")[0]; // holder is agent@machine#session
    (agents[name] ??= { name, machine: i.claim.machine, n: 0 }).n++;
  }
  const domainCounts = {};
  for (const i of items) for (const d of i.domains ?? []) domainCounts[d] = (domainCounts[d] ?? 0) + 1;
  const text = String(q ?? "");
  const tok = text.slice(text.lastIndexOf(" ") + 1).toLowerCase();
  let def = null;
  if (tok[0] === "@") {
    const w = tok.slice(1);
    const rows = Object.values(agents)
      .filter((a) => a.name.toLowerCase().includes(w))
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
      .map((a) => ({
        insert: `@${a.name}`,
        body: html`<span class="av">${a.name[0].toUpperCase()}</span
          ><span><b>${a.name}</b> <span class="text-secondary">@${a.machine}</span></span
          ><span class="ms-auto text-secondary">${a.n} claimed</span>`,
      }));
    rows.push({
      insert: "is:unclaimed",
      body: html`<span class="av">∅</span><span class="text-secondary">unclaimed</span><span class="ms-auto text-secondary">${items.filter((i) => !i.claim).length}</span>`,
    });
    def = { title: t("agents"), items: rows };
  } else if (tok[0] === "#") {
    const w = tok.slice(1);
    def = {
      title: t("domains"),
      items: Object.entries(domainCounts)
        .filter(([d]) => d.includes(w))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([d, n]) => ({
          insert: `#${d}`,
          body: html`<i class="dot" style=${`--c:${domainColors[d] ?? fallbackColor(d)}`}></i><b>#${d}</b><span class="ms-auto text-secondary">${n}</span>`,
        })),
    };
  } else if (tok.startsWith("is:")) {
    const w = tok.slice(3);
    def = {
      title: t("flags"),
      items: Object.entries(searchFlags())
        .filter(([f]) => f.includes(w))
        .map(([f, [desc]]) => ({
          insert: `is:${f}`,
          body: html`<b>is:${f}</b> <span class="text-secondary">${desc}</span>`,
        })),
    };
  }
  if (def && !def.items.length) def = null;
  return { def, tok };
};

/** The dropdown itself — mousedown+preventDefault keeps the input focused while a pick applies. */
export const SearchSug = ({ sug, sel, onPick }) => html`
  <div class="sug">
    <div class="hd">${sug.title}</div>
    ${sug.items.map(
      (s, n) => html`<div class="it ${n === sel ? "sel" : ""}" key=${s.insert}
        onMouseDown=${(e) => {
          e.preventDefault();
          onPick(s.insert, s);
        }}>${s.body}</div>`,
    )}
    <div class="ft">↑↓ select · ↩ apply · esc dismiss</div>
  </div>`;

// ---- the control -------------------------------------------------------------

/**
 * The dropdown's key handling, pure so node tests can drive it: arrows cycle
 * the highlight, Enter/Tab apply the highlighted suggestion, Enter with the
 * dropdown closed calls onEnter (the page's "open the single direct hit").
 * Returns true when the key was consumed.
 */
export const searchKeyDown = (e, sug, sel, applySug, setSugSel, onEnter) => {
  if (sug) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setSugSel((s) => (s + (e.key === "ArrowDown" ? 1 : -1) + sug.items.length) % sug.items.length);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      applySug(sug.items[sel].insert, sug.items[sel]);
      return true;
    }
  }
  if (e.key === "Enter") {
    onEnter?.();
    return true;
  }
  return false;
};

/**
 * The Esc contract SearchBox expects: true = the dropdown ate the key (the
 * query stays), false = let the box clear it. First Esc dismisses the
 * dropdown through `dismiss`; with no dropdown the key falls through and
 * the second Esc clears the query.
 */
export const searchEscape = (sug, dismiss) => {
  if (!sug) return false;
  dismiss?.();
  return true;
};

/**
 * The one search box every page mounts. Owns the suggestion state
 * (sugSel/sugOff/sugFocus — the names the old per-page copies used), the
 * dropdown, Esc (first press closes it, second clears the query through
 * SearchBox) and Enter (a highlighted suggestion applies first, else
 * onEnter — the page's "open the single direct hit" hook).
 *
 * Props:
 *   query / onQuery   — controlled value and change handler (required)
 *   storageKey        — sessionStorage key the query persists under
 *   pool              — the row set the default grammar's suggestions count
 *   suggest           — (query) => {def, tok} override for a different grammar
 *   onPick            — (insert, tok, item) override for a custom apply
 *   onEnter           — Enter with the dropdown closed
 *   bare              — render only the positioned search span (custom bars);
 *                       default renders the full PageToolbar (refresh +
 *                       search + children)
 *   wrapStyle         — style for the bare wrapper span
 *   ...rest           — forwarded to the search input (placeholder, style…)
 */
export const SmartSearch = ({
  query,
  onQuery,
  storageKey,
  pool,
  suggest,
  onPick,
  onEnter,
  refresh,
  children,
  bare = false,
  wrapStyle,
  ...inputProps
}) => {
  const [sugSel, setSugSel] = useState(0); // highlighted suggestion row
  const [sugOff, setSugOff] = useState(false); // Esc dismisses until the text changes
  const [sugFocus, setSugFocus] = useState(false); // dropdown only while the input is focused
  const { def, tok } = suggest ? suggest(query) : searchSug(query, pool);
  const sug = sugFocus && !sugOff && def?.items?.length ? def : null;
  const sel = sug ? Math.min(sugSel, sug.items.length - 1) : 0;
  const setQuery = (v) => {
    onQuery?.(v);
    if (storageKey) saveSearch(storageKey, v);
    setSugOff(false); // a new token reopens a dismissed dropdown
  };
  const applySug = (insert, item) => {
    if (onPick) return onPick(insert, tok, item);
    setQuery(String(query ?? "").slice(0, String(query ?? "").length - tok.length) + insert + " ");
  };
  const onKeyDown = (e) => searchKeyDown(e, sug, sel, applySug, setSugSel, onEnter);
  const onEscape = () => searchEscape(sug, () => setSugOff(true)); // first Esc closes the dropdown; a second clears the query
  const dropdown = sug && html`<${SearchSug} sug=${sug} sel=${sel} onPick=${applySug} />`;
  if (bare)
    return html`<span class="position-relative" style=${wrapStyle}>
      <${SearchBox}
        value=${query ?? ""}
        onChange=${setQuery}
        onKeyDown=${onKeyDown}
        onEscape=${onEscape}
        onFocus=${() => setSugFocus(true)}
        onBlur=${() => setSugFocus(false)}
        ...${inputProps}
      />${dropdown}</span>`;
  return html`<${PageToolbar}
    ...${inputProps}
    refresh=${refresh}
    query=${query ?? ""}
    onQuery=${setQuery}
    onKeyDown=${onKeyDown}
    onEscape=${onEscape}
    onFocus=${() => setSugFocus(true)}
    onBlur=${() => setSugFocus(false)}
    suggestions=${dropdown}
  >${children}</${PageToolbar}>`;
};

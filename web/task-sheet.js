// TE-0715 — the simple task sheet: the owner's approved order from
// TE-0713 (decision D-0069). taskSheet() picks every line out of the
// item's own record — no model runs when the page opens. TaskSheet draws
// the lines with the same hcard/hc classes the human card uses, so the
// sheet reads the same at desktop and phone widths. The simple item view
// mounts this in place of the human card and folds what the sheet
// already says, so a result or a question never shows twice.

import { html } from "./kit/html.js";
import { markdownToHtml } from "./markdown.js";
import * as pack from "./pack.js";
import { tk } from "./i18n.js";

// a sheet row is one line of prose — a markdown heading mark on the first
// line would print as a raw "#", and a heading only repeats the lead's
// id+title, so skip heading lines entirely and strip a lone heading's mark
const firstLine = (s) => {
  const lines = (s ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const prose = lines.find((l) => !/^#{1,6}\s/.test(l));
  return prose ?? (lines[0] ?? "").replace(/^#{1,6}\s*/, "");
};

const fill = (tpl, vars) =>
  String(tpl).replace(/\{([a-zA-Z_]+)\}/g, (all, name) => vars[name] ?? all);

const sectionBody = (sections, name) =>
  (sections ?? []).find((s) => s.heading.toLowerCase() === name)?.body.trim() ?? "";

const fhLine = (sections, key) =>
  sectionBody(sections, "for the human").match(new RegExp(`^- ${key}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? "";

const outsideScope = (sections) =>
  sectionBody(sections, "evidence").match(/^- outside scope:\s*.+$/gm)
    ?.map((l) => l.replace(/^- outside scope:\s*/, "")) ?? [];

// TE-0721 — a gate result is a record fact, never a keyword guess. Only a
// line that starts with GO or NO-GO and then a colon or dash counts. Its
// date and source come from the dated note header or the dated section
// heading that holds it.
const dateInText = (text) => {
  const m = String(text ?? "").match(/(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?/);
  if (!m) return null;
  return { date: m[1], time: m[2] ?? "", stamp: `${m[1]}${m[2] ? ` ${m[2]}` : ""}` };
};

const gateVerdicts = (sections) => {
  const out = [];
  let order = 0;
  for (const section of sections ?? []) {
    const headingDate = dateInText(section.heading);
    let context = {
      date: headingDate?.date ?? "",
      time: headingDate?.time ?? "",
      stamp: headingDate?.stamp ?? "",
      source: section.heading,
    };
    for (const line of String(section.body ?? "").split("\n")) {
      const noteHead = line.match(/^\*\*(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?\s*·\s*([^*]+?)\*\*\s*$/);
      if (noteHead) {
        const stamp = `${noteHead[1]}${noteHead[2] ? ` ${noteHead[2]}` : ""}`;
        context = {
          date: noteHead[1],
          time: noteHead[2] ?? "",
          stamp,
          source: `${section.heading} ${stamp} · ${noteHead[3].trim()}`,
        };
        continue;
      }
      const plainLine = line.replaceAll("**", "");
      const verdict = plainLine.match(/^\s*(?:[-*]\s*)?(GO|NO-GO)\s*(?::|—|–|-)\s*(.+?)\s*$/i);
      if (!verdict) continue;
      out.push({
        verdict: verdict[1].toUpperCase(),
        detail: verdict[2].trim(),
        date: context.date,
        time: context.time,
        stamp: context.stamp,
        source: context.source,
        order: order++,
      });
    }
  }
  return out;
};

const gateTime = (v) => {
  if (!v.date) return Number.NEGATIVE_INFINITY;
  return Date.parse(`${v.date}T${v.time || "00:00"}:00Z`);
};

const gateTitleScope = (title) =>
  String(title ?? "").match(/^\s*(?:go|no-go)\s+gate\s*:\s*(.+?)\s*$/i)?.[1] ?? "";

const gateScope = (verdict, title) => {
  const explicit = verdict.detail.match(/\bscope\s*:\s*([^.;]+)/i)?.[1]?.trim();
  if (explicit) return explicit;
  const titleScope = gateTitleScope(title);
  if (titleScope) return titleScope;
  if (/\brehearsal only\b/i.test(verdict.detail)) return "rehearsal only";
  if (/\bfor rehearsal\b/i.test(verdict.detail)) return "rehearsal";
  return "";
};

const gateModel = (sections, title, dependents) => {
  const all = gateVerdicts(sections);
  if (!all.length) return null;
  const ordered = [...all].sort((a, b) => gateTime(a) - gateTime(b) || a.order - b.order);
  const latest = ordered.at(-1);
  if (ordered.some((v) => !v.date)) return { warning: tk("sheetGateNotRelease") };
  const scope = gateScope(latest, title);
  const uncertain = /\b(maybe|perhaps|unclear|ambiguous|probably|possibly)\b|\?/i.test(latest.detail);
  const sameStamp = latest.time ? ordered.filter((v) => v.stamp && v.stamp === latest.stamp) : [];
  const conflicted = new Set(sameStamp.map((v) => v.verdict)).size > 1;
  if (!latest.date || !scope || uncertain || conflicted) return { warning: tk("sheetGateNotRelease") };
  const previous = [...ordered].reverse().find((v) => v !== latest && v.verdict !== latest.verdict);
  const releaseDependent = (dependents ?? []).find((d) =>
    !pack.isTerminal(d.status) && /\b(publish|deploy|deployment|release)\b/i.test(d.title ?? ""),
  );
  return { latest, scope, previous, releaseDependent, valid: true };
};

// "4 path(s) in teamengage" — the scope an approval sends an agent to touch
const scopeWords = (touches) => {
  const list = (touches ?? []).filter(Boolean);
  if (!list.length) return "";
  const repos = [...new Set(list.map((e) => e.split(":")[0].trim()).filter(Boolean))];
  return fill(tk("sheetPaths"), { count: list.length, repos: repos.join(", ") });
};

/**
 * One sheet for one item — the model the card draws:
 *   id     — the item id, first on the lead line
 *   kind   — "approve" | "ask" | "accept" | "finished" | "ended" | "open"
 *   place  — the point in the item's history, after the id on the lead
 *   body   — the plain statement (the simple text, the question, the claim)
 *   rows   — labelled lines in order: result, problem, recommended,
 *            outside scope, limit — each taken from the record as written
 *   lines  — unlabelled lines after the rows (the approve/refuse line)
 *   slot   — "answer" | "accept" | null — which action row the caller mounts
 *   settle — the closing line on a terminal sheet ("Nothing to decide.")
 *   consumesQuestion — the sheet already carries the open question; the
 *            page must not draw its own question block again
 *
 * Every kind keeps the record's own status word in `place` — the sheet
 * never claims a decision the record does not hold, and a missing Simple
 * section falls back to the plain text that exists, then the title.
 */
export const taskSheet = ({
  it,
  simple = "",
  verify = [],
  checks = [],
  verifyStale = false,
  submitted = false,
  digestOutcome = "",
  autoAcceptAt,
  autoAcceptText = "",
  dependents = [],
}) => {
  const meta = it?.meta ?? {};
  const st = String(meta.status ?? "");
  const stText = String(pack.statusLabel(st) || st).replaceAll("_", " ");
  const PH = pack.phaseMap();
  const phase = pack.phaseOf(st);
  const flag = pack.flagOf(st);
  const terminal = pack.isTerminal(st);
  const sections = it?.sections;
  const summary = fhLine(sections, "summary");
  const what = fhLine(sections, "what");
  const q = meta.question;
  const review = meta.ai_review;
  const humanQuestion = Boolean(q && !q.to); // a peer's question is not the human's to answer

  let kind = "open";
  if (phase === PH.draft) kind = "approve";
  else if (phase === PH.in_review) kind = "accept";
  else if (phase === PH.done) kind = "finished";
  else if (terminal) kind = "ended";
  else if (flag === "awaiting" && humanQuestion) kind = "ask";

  // unresolved objections and gaps — findings without an answer always
  // name themselves; a missing, failed or stale check only counts once a
  // submission claims the work is finished
  const limits = [];
  for (const f of meta.findings ?? []) {
    if (!f.state) limits.push(`${f.severity}: ${f.text}${f.where ? ` (${f.where})` : ""}`);
  }
  if (submitted || kind === "accept" || kind === "finished") {
    const ran = new Set(verify.map((r) => r.check));
    for (const name of checks) if (!ran.has(name)) limits.push(fill(tk("sheetCheckNoResult"), { name }));
    for (const r of verify) if (!r.passed) limits.push(fill(tk("sheetCheckFailed"), { name: r.check }));
    if (verifyStale) limits.push(tk("sheetCheckStale"));
    if (meta.unverified_reason) limits.push(meta.unverified_reason);
  }

  const plain = simple.trim() || firstLine(summary) || firstLine(what) || (meta.title ?? "").trim();
  const rows = [];
  const lines = [];
  const gate = gateModel(sections, meta.title, dependents);
  const gateRows = [];
  if (gate?.valid) {
    gateRows.push(
      { k: tk("sheetResult"), text: `${gate.latest.verdict} — ${gate.latest.stamp}` },
      { k: tk("source"), text: gate.latest.source },
      { k: tk("sheetScope"), text: gate.scope },
    );
    if (gate.previous) {
      gateRows.push({
        k: tk("sheetChange"),
        text: fill(tk("sheetGateChange"), {
          from: gate.previous.verdict,
          fromDate: gate.previous.stamp || tk("unknown"),
          to: gate.latest.verdict,
          toDate: gate.latest.stamp,
        }),
      });
    }
    const dep = gate.releaseDependent;
    const depText = dep ? `${dep.ref}${dep.title ? ` — ${dep.title}` : ""}` : "";
    gateRows.push({
      k: tk("sheetLimit"),
      text: dep
        ? fill(tk("sheetGateSeparate"), { scope: gate.scope, task: depText })
        : fill(tk("sheetGateLimited"), { scope: gate.scope }),
    });
  }
  let body = "";
  let place = stText;
  let settle = "";
  let slot = null;

  if (kind === "approve") {
    place = fill(tk("sheetPlaceDraft"), { status: stText });
    body = plain;
    const scope = scopeWords(meta.touches);
    lines.push(
      fill(tk(pack.typeFlag(meta.type, "claimable") ? "sheetApproveAgent" : "sheetApprovePlain"), {
        scope: scope ? `: ${scope}` : "",
      }),
    );
  } else if (kind === "ask") {
    place = tk("sheetPlaceAsk");
    body = q.text;
    if (q.context?.trim()) rows.push({ k: tk("problem"), text: q.context.trim() });
    for (const l of limits) rows.push({ k: tk("sheetLimit"), text: l });
    slot = "answer";
  } else if (kind === "accept") {
    place = autoAcceptAt
      ? fill(tk("sheetPlaceAuto"), { status: stText, when: autoAcceptText })
      : fill(tk("sheetPlaceReview"), { status: stText });
    body = firstLine(summary) || firstLine(what) || simple.trim() || (meta.title ?? "").trim();
    const ah = review?.ask_human;
    const problem =
      ah?.problem?.trim() ||
      (review?.verdict === "issues" ? firstLine(review?.summary) || firstLine(review?.note) : "");
    if (problem) rows.push({ k: tk("problem"), text: problem });
    const recommended =
      ah?.recommendation?.trim() ||
      (review ? (review.verdict === "ok" ? tk("accept") : tk("sheetSendBack")) : "");
    if (recommended) rows.push({ k: tk("sheetRecommended"), text: recommended });
    for (const l of outsideScope(sections)) rows.push({ k: tk("outsideScope"), text: l });
    for (const l of limits) rows.push({ k: tk("sheetLimit"), text: l });
    slot = "accept";
  } else if (kind === "finished") {
    if (!gate?.valid) {
      rows.push({
        k: tk("sheetResult"),
        text: firstLine(summary) || firstLine(what) || firstLine(digestOutcome) || firstLine(plain),
      });
    }
    for (const l of limits) rows.push({ k: tk("sheetLimit"), text: l });
    settle = tk("sheetNothingToDecide");
  } else if (kind === "ended") {
    body = plain;
    settle = tk("sheetNothingToDecide");
  } else {
    if (flag === "pauses") place = fill(tk("sheetPlaceOnHold"), { status: stText });
    else if (it?.claim && !it.claim.dead) {
      place = fill(tk("sheetPlaceHolder"), { status: stText, holder: it.claim.holder });
    } else if (phase === PH.ready) place = fill(tk("sheetPlaceReady"), { status: stText });
    body = plain;
    for (const l of limits) rows.push({ k: tk("sheetLimit"), text: l });
  }
  if (gate?.valid) rows.unshift(...gateRows);
  else if (gate?.warning) rows.push({ k: tk("sheetLimit"), text: gate.warning });
  return { id: meta.id ?? "", kind, place, body, rows, lines, settle, slot, consumesQuestion: kind === "ask" };
};

/**
 * The sheet card — the lead carries the id and the point in history, then
 * the plain statement, the labelled rows, the unlabelled lines, the
 * caller's action slot, and the closing line. No author command shows —
 * the text is the record's or a fixed approved phrase.
 */
export const TaskSheet = ({ sheet, children }) => html`
  <div class="card hcard tsheet mt-2 mb-2">
    <div class="card-body py-2 px-3">
      <div class="hc-line tsheet-lead"><b>${sheet.id}</b> — ${sheet.place}</div>
      ${sheet.body
        ? html`<div class="md-view hc-simple" dangerouslySetInnerHTML=${{ __html: markdownToHtml(sheet.body) }} />`
        : ""}
      ${sheet.rows.map((r, i) => html`<div class="hc-line" key=${`r${i}`}><span class="hc-k">${r.k}</span> ${r.text}</div>`)}
      ${sheet.lines.map((l, i) => html`<div class="hc-line" key=${`l${i}`}>${l}</div>`)}
      ${children}
      ${sheet.settle ? html`<div class="hc-line text-secondary">${sheet.settle}</div>` : ""}
    </div>
  </div>`;

/**
 * The human's accept/send-back row — shared by the sheet's accept slot
 * and the full view's human card so both keep the same actions, meanings
 * and confirmation steps (the callers hand in the same callbacks).
 */
export const ReviewActions = ({ onAccept, onSendBack, onFollowUp, onHold }) => html`
  <div class="d-flex gap-2 mt-2 flex-wrap">
    <button type="button" class="btn btn-sm btn-success" title=${tk("acceptMergeWork")} onClick=${onAccept}>${tk("accept")}</button>
    <button type="button" class="btn btn-sm btn-outline-warning" title=${tk("sendBackCoderTitle")} onClick=${onSendBack}>${tk("sendBackCoder")}</button>
    <button type="button" class="btn btn-sm btn-outline-primary" title=${tk("proposeFollowUpTitle")} onClick=${onFollowUp}>${tk("createFollowUp")}</button>
    <button type="button" class="btn btn-sm btn-outline-secondary" title=${tk("holdReviewTitle")} onClick=${onHold}>${tk("ho" + "ld")}</button>
  </div>`;

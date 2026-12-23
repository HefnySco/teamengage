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

// TE-0806: the same predicate the daemon's evidenceCommits applies — a
// `- commit repo@sha` line; anything else means the submission lists no
// commits and accept can only refuse or close it by hand
const commitsListed = (sections) =>
  /^- commit\s+\S+@[0-9a-f]{7,40}\b/m.test(sectionBody(sections, "evidence"));

const checkName = (check) => (typeof check === "string" ? check : check?.name ?? "");

const checkScopeLabel = (check) => {
  const name = checkName(check);
  const run = typeof check === "object" && check ? check.run ?? "" : "";
  const workspace_check = /workspace validation|\bte\s+validate\b/i.test(`${name} ${run}`);
  return tk(workspace_check ? "sheetScopeWorkspace" : "sheetScopeTask");
};

const checkErrorDetail = (result) => {
  const lines = String(result?.output_tail ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const line = lines.find((text) => /error|failed|failure|not ok|exception/i.test(text)) ?? lines.at(-1);
  return ` — ${line.slice(0, 180)}`;
};

const proofPathAlone = (evidence_records, verify, artifacts) => {
  if ((artifacts ?? []).length > 0 || (verify ?? []).some((result) => result.passed)) return false;
  const structured_commit = (evidence_records ?? []).some((record) =>
    (Array.isArray(record.fields?.commits) && record.fields.commits.length > 0) ||
    /^-\s*commit\s/m.test(record.body ?? ""),
  );
  if (structured_commit) return false;
  const evidence_text = (evidence_records ?? []).map((record) => record.body ?? "").join("\n");
  return /(?:^|\s)(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*+@-]+/.test(evidence_text);
};

const proofRowsFor = ({ artifacts, evidence_records, machine, artifact_href, verify }) => {
  const rows = [];
  for (const artifact of artifacts ?? []) {
    const artifact_name = artifact.caption?.trim() || artifact.path;
    const artifact_machine = artifact.machine && artifact.machine !== "unknown" ? artifact.machine : "";
    let text = fill(tk("sheetProofUnknownLocation"), { artifact: artifact_name });
    if (artifact.local) text = fill(tk("sheetProofLocal"), { artifact: artifact_name });
    else if (artifact_machine && machine && artifact_machine !== machine) {
      text = fill(tk("sheetProofMissingHere"), { artifact: artifact_name, machine: artifact_machine });
    } else if (artifact_machine && machine && artifact_machine === machine) {
      text = fill(tk("sheetProofMissingLocal"), { artifact: artifact_name });
    } else if (artifact_machine) {
      text = fill(tk("sheetProofMissingHere"), { artifact: artifact_name, machine: artifact_machine });
    }
    rows.push({
      k: tk("sheetProof"),
      text,
      href: artifact.local && typeof artifact_href === "function" ? artifact_href(artifact.path.replace(/^\.artifacts\//, "")) : undefined,
    });
  }
  if ((artifacts ?? []).length > 0) return rows;
  if (proofPathAlone(evidence_records, verify, artifacts)) {
    const machines = [...new Set((evidence_records ?? [])
      .map((record) => record.machine)
      .filter((name) => name && name !== "unknown"))];
    if (machines.length > 0 && machine && machines.every((name) => name !== machine)) {
      rows.push({ k: tk("sheetProof"), text: fill(tk("sheetProofOtherHost"), { machine: machines.join(", ") }) });
    } else if (machines.length === 0 && (evidence_records ?? []).length > 0) {
      rows.push({ k: tk("sheetProof"), text: tk("sheetProofUnknownHost") });
    } else {
      rows.push({ k: tk("sheetProof"), text: tk("sheetProofPathOnly") });
    }
    return rows;
  }
  const structured_commit = (evidence_records ?? []).some((record) =>
    (Array.isArray(record.fields?.commits) && record.fields.commits.length > 0) ||
    /^-\s*commit\s/m.test(record.body ?? ""),
  );
  if (!(verify ?? []).some((result) => result.passed) && !structured_commit) {
    rows.push({ k: tk("sheetProof"), text: tk("sheetProofNoArtifact") });
  }
  return rows;
};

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
  workspace = "",
  simple = "",
  verify = [],
  checks = [],
  verifyStale = false,
  submitted = false,
  digestOutcome = "",
  autoAcceptAt,
  autoAcceptText = "",
  dependents = [],
  artifacts,
  evidence_records,
  machine = "",
  artifact_href,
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
    const latest_results = new Map();
    for (const result of verify) latest_results.set(result.check, result);
    const passed_checks = [];
    let check_attention = false;
    for (const check of checks) {
      const name = checkName(check);
      const scope = checkScopeLabel(check);
      const result = latest_results.get(name);
      if (!result) {
        check_attention = true;
        limits.push(fill(tk("sheetCheckNoResult"), { scope, name }));
      } else if (!result.passed) {
        check_attention = true;
        limits.push(fill(tk("sheetCheckFailed"), { scope, name, detail: checkErrorDetail(result) }));
      } else {
        passed_checks.push(fill(tk("sheetCheckPassed"), { scope, name }));
      }
    }
    for (const result of latest_results.values()) {
      if (!result.passed && !checks.some((check) => checkName(check) === result.check)) {
        check_attention = true;
        limits.push(fill(tk("sheetCheckFailed"), { scope: tk("sheetScopeTask"), name: result.check, detail: checkErrorDetail(result) }));
      }
    }
    if (check_attention) limits.unshift(...passed_checks);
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
    // TE-0806: a submission with no commits cannot merge work — the accept
    // refusal names te done / reject, so the sheet shows the same hint
    if (!commitsListed(sections))
      rows.push({ k: tk("sheetNoCommits"), text: fill(tk("sheetNoCommitsHint"), { id: meta.id ?? "", ws: workspace }) });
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
  if ((submitted || kind === "accept" || kind === "finished") && (artifacts !== undefined || evidence_records !== undefined)) {
    rows.push(...proofRowsFor({ artifacts: artifacts ?? [], evidence_records: evidence_records ?? [], machine, artifact_href, verify }));
  }
  if (gate?.valid) rows.unshift(...gateRows);
  else if (gate?.warning) rows.push({ k: tk("sheetLimit"), text: gate.warning });
  return { id: meta.id ?? "", kind, place, body, rows, lines, settle, slot, consumesQuestion: kind === "ask" };
};

// TE-0841 — the technical tab's text for a pack doc node: the indexed
// preamble plus every `## ` section in source order. Sections the page
// already draws elsewhere — the simple/walkthrough/evidence tabs and the
// notes/thoughts/history folds — stay out so nothing shows twice; only the
// first occurrence of each is skipped, a repeated heading is content the
// page's first-match lookup never shows. Summary and Acceptance do not
// count as design content: a doc holding only them keeps the caller's
// fallback. Returns undefined for a plain item (no indexed preamble) and
// for a doc with no body of its own.
const DOC_PAGE_SECTIONS = new Set(["simple", "walkthrough", "evidence", "notes", "thoughts", "log"]);
const DOC_FALLBACK_SECTIONS = new Set(["summary", "acceptance"]);

export const documentBodyText = (it) => {
  if (typeof it?.preamble !== "string") return undefined;
  const preamble = it.preamble;
  const sections = Array.isArray(it?.sections) ? it.sections : [];
  const seen = new Set();
  const shown = sections.filter((s) => {
    const h = String(s?.heading ?? "").toLowerCase();
    if (!DOC_PAGE_SECTIONS.has(h)) return true;
    if (seen.has(h)) return true;
    seen.add(h);
    return false;
  });
  const hasDesign =
    preamble.trim() !== "" ||
    shown.some((s) => !DOC_FALLBACK_SECTIONS.has(String(s?.heading ?? "").toLowerCase()));
  if (!hasDesign) return undefined;
  return preamble + shown.map((s) => `## ${s.heading}\n${s.body}`).join("");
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
      ${sheet.rows.map((r, i) => html`<div class="hc-line" key=${`r${i}`}><span class="hc-k">${r.k}</span> ${r.href ? html`<a href=${r.href} target="_blank" rel="noreferrer">${r.text}</a>` : r.text}</div>`)}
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

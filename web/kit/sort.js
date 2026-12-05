// The order control and the sort table, moved out of app.js: one button
// per field; clicking the active field flips its direction. Shared by the
// board (cards inside each column), the inbox (rows inside each group)
// and plans; an empty eff means "keep the server's order". `fields` picks
// which buttons show (plans swap in completion/size).
import { html } from "./html.js";
import { t } from "../i18n.js";

// board card order: created = creation date, updated = last touched (updated, else created), name = title — id breaks ties
const byId = (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true });
const byCreated = (a, b) => (a.created ?? "").localeCompare(b.created ?? "") || byId(a, b);
const byUpdated = (a, b) => (b.updated ?? b.created ?? "").localeCompare(a.updated ?? a.created ?? "") || byId(a, b);
// plans carry plan_progress, ideas carry idea_progress — same done/total shape
const progressOf = (i) => i.plan_progress ?? i.idea_progress;
const pctDone = (i) => {
  const t = progressOf(i)?.total ?? 0;
  return t ? (progressOf(i)?.done ?? 0) / t : 0;
};
export const SORTS = {
  "created-asc": byCreated,
  "created-desc": (a, b) => byCreated(b, a),
  "updated-desc": byUpdated,
  "updated-asc": (a, b) => byUpdated(b, a),
  "name-asc": (a, b) => (a.title ?? "").localeCompare(b.title ?? "") || byId(a, b),
  "name-desc": (a, b) => (b.title ?? "").localeCompare(a.title ?? "") || byId(a, b),
  "completion-desc": (a, b) => pctDone(b) - pctDone(a) || byId(a, b),
  "completion-asc": (a, b) => pctDone(a) - pctDone(b) || byId(a, b),
  "size-desc": (a, b) => (progressOf(b)?.total ?? 0) - (progressOf(a)?.total ?? 0) || byId(a, b),
  "size-asc": (a, b) => (progressOf(a)?.total ?? 0) - (progressOf(b)?.total ?? 0) || byId(a, b),
};
// fields that read most naturally biggest-first — the first click gives desc
const DESC_FIRST = new Set(["updated", "completion", "size"]);
export const SortSeg = ({ eff, onSort, title, fields = [["created", "created"], ["updated", "updated"], ["name", "AZ"]] }) => {
  const btn = (field, rawLabel) => {
    const label = rawLabel === "AZ" ? rawLabel : t(rawLabel);
    const on = eff.startsWith(field);
    const desc = eff.endsWith("desc");
    const text =
      field === "name" && on ? (desc ? "Z→A" : "A→Z")
      : on ? `${label} ${desc ? "↓" : "↑"}`
      : label;
    const next = !on ? `${field}-${DESC_FIRST.has(field) ? "desc" : "asc"}` : desc ? `${field}-asc` : `${field}-desc`;
    return html`<button class="btn btn-outline-secondary${on ? " active" : ""}" title=${title} onClick=${() => onSort(next)}>${text}</button>`;
  };
  return html`<span class="btn-group btn-group-sm" role="group">${fields.map(([f, l]) => btn(f, l))}</span>`;
};

// TE-0543 / SV7 — the small pieces the generic view screens share: one
// stored column value → display text, and the status/type chips a row or
// tree node prints. DOM-free like pack.js so tests can exercise the
// formatting without a browser.
import { html } from "../app.js";
import * as pack from "../pack.js";

/** One column value → text: lists join, objects stringify, nulls print an em dash. */
export const valueText = (v) => {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return v.map(valueText).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};

/** The haystack a list filter box searches — id, title, kind words and every column value. */
export const rowHay = (row) =>
  [row.id, row.title, row.status, row.type, row.phase, ...Object.values(row.values ?? {})]
    .map(valueText)
    .join(" ");

export const StatusBadge = ({ status }) =>
  html`<span class=${`badge ${pack.statusBadge(status)}`}>${pack.statusLabel(status)}</span>`;

export const TypeChip = ({ type }) =>
  html`<span class=${`badge border ${pack.typeTint(type)}`}>${pack.typeLabel(type)}</span>`;

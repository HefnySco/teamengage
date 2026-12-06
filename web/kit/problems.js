// TE-0618 / PG1 — the found-problems controls, moved out of app.js so a
// pack screen can mount them through the kit: the chip, one problem row
// and the chip-plus-list pair that lazy-fetches
// /api/items/<id>/problems on first open. Same markup the item page and
// the feature panel always had — the kit object a screen gets carries
// all three.
import { useState } from "preact/hooks";
import { html } from "./html.js";
import { api } from "./net.js";
import * as pack from "../pack.js";
import { toast } from "../dialogs.js";
import { tt } from "../i18n.js";
import { Badge } from "./badges.js";

// ---- found problems — open/done problem counts on a plan (from the index), shown as a chip
export const ProblemChip = ({ p, on, onToggle }) => {
  if (!p || p.open + p.done === 0) return null;
  return html`<span class="plan-chip ${p.open > 0 ? "ps-problem" : "ps-done"}${onToggle ? " clickable" : ""}${on ? " on" : ""}"
    title="problems found in this plan: ${p.open} open, ${p.done} done${onToggle ? (on ? " — click to fold the list" : " — click to list them") : ""}"
    onClick=${onToggle ? (e) => { e.stopPropagation(); onToggle(); } : null}>problems ${p.open} open / ${p.done} done</span>`;
};
// one problem inside the expandable list — id, status, title; opens the item
export const ProblemRow = ({ i, onOpen }) => html`
  <div class="d-flex align-items-center gap-2 py-1 plan-li prob-li" style=${{ cursor: "pointer" }}
    onClick=${(e) => {
      e.stopPropagation(); // don't also trigger the host row/card's own open
      onOpen(i.id);
    }}>
    <span style=${{ width: "1rem", textAlign: "center" }} title="problem found in this plan">!</span>
    <span class="id text-nowrap">${i.id}</span>
    <${Badge} s=${i.status} />
    <span class="text-truncate" title=${i.title}>${i.title}</span>
  </div>`;
// the shared plan-problems control: the chip plus its expandable list — the
// same on every surface (plans tree, board card, item page). The list drops
// to a full-width line under the chip (the host row needs flex-wrap); the
// first expand fetches the same set plan_problems counts
export const PlanProblems = ({ id, p, onOpen }) => {
  const [on, setOn] = useState(false);
  const [rows, setRows] = useState(undefined);
  if (!p || p.open + p.done === 0) return null;
  const toggle = () => {
    setOn(!on);
    if (!on && rows === undefined)
      api(`/api/items/${id}/problems`).then(
        (r) => setRows(r.problems ?? []),
        (e) => {
          toast(tt`${id}: ${e.message}`);
          setRows([]);
        },
      );
  };
  return html`
    <${ProblemChip} p=${p} on=${on} onToggle=${toggle} />
    ${on && html`<div class="prob-list" onClick=${(e) => e.stopPropagation()}>
      ${rows === undefined
        ? html`<div class="prob-li text-secondary">…</div>`
        : rows.length === 0
          ? html`<div class="prob-li text-secondary">none left</div>`
          : rows.map((r) => html`<${ProblemRow} key=${r.id} i=${r} onOpen=${onOpen} />`)}
    </div>`}`;
};
// the item page header's problems control: PlanProblems for a container
// item only — the same gate the header's container branch makes, so a pack
// screen (and the mount test) exercises the identical check. `it` is the
// item detail ({ meta: { id, type }, plan_problems }); flat list rows work
// too (id/type at the top level, like PlanBadge reads them)
export const ItemPlanProblems = ({ it, onOpen }) => {
  if (!pack.typeFlag(it.meta?.type ?? it.type, "container")) return null;
  return html`<${PlanProblems} id=${it.id ?? it.meta?.id} p=${it.plan_problems} onOpen=${onOpen} />`;
};

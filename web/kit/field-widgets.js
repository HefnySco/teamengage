// TE-0663 / TE-0661 — the pack-declared item layout's field widgets.
// GET /api/items/<id> serves `layout` (TE-0662): header chips beside the
// title, one strip band under it and foldable sections. This module owns
// the widget catalog (chip, date, range, text, markdown, link, tags,
// check, ref), the tone → Bootstrap-variant map and the in-place editor:
// an editable entry shows a dashed underline and a click opens a popover
// with the FieldCell control, saved one field per POST /fields call.
// fieldDraftValue/fieldPatchValue/FieldCell moved here from app.js —
// FieldsPanel imports them back. Import-safe in node tests: the kit
// convention, no app.js import.
import { useEffect, useState } from "preact/hooks";
import { html } from "./html.js";
import { api, post } from "./net.js";
import { toast } from "../dialogs.js";
import { markdownToHtml } from "../markdown.js";
import { pickLang } from "../i18n.js";

// ---- FieldCell (moved from app.js, TE-0658) ---------------------------------
// the pack's `editable:` list arrives as editable_fields; each spec's kind
// picks the control. One save = one POST, one kernel write, one Log line.
export const fieldDraftValue = (f) => {
  const v = f.value;
  switch (f.kind) {
    case "boolean": return v === true ? "true" : v === false ? "false" : "";
    case "date": return typeof v === "string" ? v.slice(0, 10) : "";
    case "object": return v === undefined || v === null ? "" : JSON.stringify(v);
    case "array":
    case "ref": return Array.isArray(v) ? v.join(", ") : v === undefined || v === null ? "" : String(v);
    default: return v === undefined || v === null ? "" : String(v);
  }
};
export const fieldPatchValue = (f, draft) => {
  if (draft === "") return f.optional ? null : undefined;
  switch (f.kind) {
    case "boolean": return draft === "true";
    case "int": case "number": {
      const n = Number(draft);
      return f.kind === "int" ? Math.trunc(n) : n;
    }
    case "array":
      return f.items === "object" ? JSON.parse(draft) : draft.split(",").map((x) => x.trim()).filter(Boolean);
    case "ref": return draft.trim();
    case "object": return JSON.parse(draft);
    default: return draft;
  }
};
export const FieldCell = ({ f, value, onInput, pool }) => {
  const lbl = html`<span class="text-secondary small me-2 item-lbl">${f.name}</span>`;
  if (f.kind === "enum")
    return html`${lbl}<select class="form-select form-select-sm w-auto" value=${value} onChange=${(e) => onInput(e.target.value)}>
      <option value="">—</option>
      ${(f.values ?? []).map((v) => html`<option value=${v}>${v}</option>`)}
    </select>`;
  if (f.kind === "boolean")
    return html`${lbl}<select class="form-select form-select-sm w-auto" value=${value} onChange=${(e) => onInput(e.target.value)}>
      <option value="">—</option><option value="true">true</option><option value="false">false</option>
    </select>`;
  if (f.kind === "ref")
    return html`${lbl}<input class="form-control form-control-sm" style="max-width:22rem" list=${`te-field-${f.name}`} placeholder="item id" value=${value} onInput=${(e) => onInput(e.target.value)} />
      <datalist id=${`te-field-${f.name}`}>${(pool ?? []).map((r) => html`<option value=${r.id}>${r.title ?? r.id}</option>`)}</datalist>`;
  const ty = f.kind === "date" ? "date" : f.kind === "int" || f.kind === "number" ? "number" : "text";
  const ph = f.kind === "object" ? "JSON" : f.kind === "array" && f.items === "object" ? "JSON array" : f.kind === "array" ? "comma, separated" : "";
  return html`${lbl}<input class="form-control form-control-sm" style="max-width:22rem" type=${ty} step=${f.kind === "number" ? "any" : undefined} placeholder=${ph} value=${value} onInput=${(e) => onInput(e.target.value)} />`;
};

// ---- layout entry rendering (TE-0663) ---------------------------------------

// the pack's tone names map to the theme's Bootstrap variants — accent is
// primary, muted is secondary; the text-bg-* classes follow light/dark
const TONE_VARIANT = { danger: "danger", warning: "warning", success: "success", accent: "primary", muted: "secondary" };
const toneVariant = (tone) => TONE_VARIANT[tone] ?? "secondary";

const hasValue = (v) =>
  v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

const entryLabel = (entry) => pickLang(entry.label) || "";

const DAY_MS = 86_400_000;
const absDate = (value) => {
  const s = String(value ?? "");
  const t = Date.parse(s);
  if (Number.isNaN(t)) return s;
  return s.slice(0, 10);
};
// "in 3 days" / "2 days late" — the same UTC-day positions the kernel's
// layoutOf computes for tone keys
const relativeDate = (value) => {
  const t = Date.parse(String(value ?? ""));
  if (Number.isNaN(t)) return absDate(value);
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const d = new Date(t);
  const diff = Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - today) / DAY_MS);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff === -1) return "yesterday";
  return diff > 0 ? `in ${diff} days` : `${-diff} days late`;
};

// the icon names the shipped packs use — unknown names draw nothing
// (the entry's label still names the field)
const FIELD_ICONS = {
  clock: () => html`<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5a.5.5 0 0 0-1 0V9a.5.5 0 0 0 .252.434l3.5 2a.5.5 0 0 0 .496-.868L8 8.71z"/><path d="M8 16A8 8 0 1 0 8 0a8 8 0 0 0 0 16m7-8A7 7 0 1 1 1 8a7 7 0 0 1 14 0"/></svg>`,
  repeat: () => html`<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.534 7h3.932a.25.25 0 0 1 .192.41l-1.966 2.36a.25.25 0 0 1-.384 0l-1.966-2.36a.25.25 0 0 1 .192-.41z"/><path d="M1 11.5a.5.5 0 0 0 .5.5h11a.5.5 0 0 0 .5-.5v-7a.5.5 0 0 0-.5-.5h-11a.5.5 0 0 0-.5.5z"/></svg>`,
  calendar: () => html`<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 0a.5.5 0 0 1 .5.5V1h8V.5a.5.5 0 0 1 1 0V1h1a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2h1V.5a.5.5 0 0 1 .5-.5M1 4v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V4z"/></svg>`,
};
const FieldIcon = ({ name }) => {
  const Icon = FIELD_ICONS[name];
  return Icon ? html`<span class="pk-ico">${Icon()}</span>` : null;
};

// the value text a chip or the strip's label line shows — widget-aware but
// always plain text (markdown/link/ref collapse to their text)
const plainText = (entry) => {
  const v = entry.value;
  if (!hasValue(v)) return "—";
  switch (entry.widget) {
    case "date": return entry.relative === true ? relativeDate(v) : absDate(v);
    case "range": {
      const [a, b] = Array.isArray(v) ? v : [v, undefined];
      const fmt = (x) => (hasValue(x) ? absDate(x) : "—");
      return `${fmt(a)} → ${fmt(b)}`;
    }
    case "check": return v === true ? "yes" : "no";
    case "tags": return (Array.isArray(v) ? v : [v]).map(String).join(", ");
    case "markdown": return String(v).replace(/[#*[\]()]/g, "").replace(/\s+/g, " ").trim();
    case "ref": return Array.isArray(v) ? v.join(", ") : String(v);
    default: return String(v);
  }
};

// one layout entry's widget body — the display half of PackField
const FieldBody = ({ entry }) => {
  const v = entry.value;
  switch (entry.widget) {
    case "chip": {
      const tone = toneVariant(entry.tone);
      const lbl = entryLabel(entry);
      return html`<span class="badge text-bg-${tone} pk-chip">${lbl ? `${lbl}: ` : ""}${plainText(entry)}</span>`;
    }
    case "date": {
      const text = entry.relative === true ? relativeDate(v) : absDate(v);
      return html`<span class="pk-val${entry.tone ? ` text-${toneVariant(entry.tone)}-emphasis` : ""}" title=${hasValue(v) ? absDate(v) : ""}>${hasValue(v) ? text : "—"}</span>`;
    }
    case "range": {
      const [a, b] = Array.isArray(v) ? v : [v, undefined];
      const fmt = (x) => (hasValue(x) ? absDate(x) : "—");
      return html`<span class="pk-val">${fmt(a)} → ${fmt(b)}</span>`;
    }
    case "markdown":
      return hasValue(v)
        ? html`<div class="md-view pk-md" dangerouslySetInnerHTML=${{ __html: markdownToHtml(String(v)) }} />`
        : html`<span class="pk-val text-secondary">—</span>`;
    case "link": {
      const s = hasValue(v) ? String(v) : "";
      return /^https?:\/\//i.test(s)
        ? html`<a class="pk-val" href=${s} target="_blank" rel="noopener noreferrer">${s}</a>`
        : html`<span class="pk-val">${s || "—"}</span>`;
    }
    case "tags": {
      const list = hasValue(v) ? (Array.isArray(v) ? v : [v]) : [];
      return list.length
        ? html`<span class="d-inline-flex flex-wrap gap-1">${list.map((x) => html`<span key=${String(x)} class="badge text-bg-light border">${String(x)}</span>`)}</span>`
        : html`<span class="pk-val text-secondary">—</span>`;
    }
    case "check":
      return html`<span class="pk-val${v === true ? " text-success" : " text-secondary"}">${v === true ? "✓" : "—"}</span>`;
    case "ref": {
      const list = hasValue(v) ? (Array.isArray(v) ? v : [v]) : [];
      return list.length
        ? html`<span class="d-inline-flex flex-wrap gap-1">${list.map((x) => html`<a key=${String(x)} class="item id" href=${`#/item/${x}`}>${String(x)}</a>`)}</span>`
        : html`<span class="pk-val text-secondary">—</span>`;
    }
    default:
      return html`<span class="pk-val">${hasValue(v) ? String(v) : "—"}</span>`;
  }
};

// the editor popover's field specs — one per stored field of the entry;
// a range pair edits its two date fields. `fields` is the brief's
// editable_fields so optional/values come from the same source
const entrySpecs = (entry, editableFields) =>
  (entry.fields ?? [entry.name]).map((name, i) => {
    const known = (editableFields ?? []).find((f) => f.name === name);
    return {
      name,
      kind: entry.fields?.length > 1 ? "date" : entry.kind,
      label: known?.label ?? name,
      values: known?.values ?? entry.values,
      optional: known?.optional ?? true,
      value: entry.fields?.length > 1 ? entry.value?.[i] : entry.value,
    };
  });

// the popover body — one FieldCell per field, one Save = one POST carrying
// only the changed fields (a single-field entry is one field per save)
const FieldPopover = ({ itemId, specs, onSaved, onClose }) => {
  const [draft, setDraft] = useState({});
  const [busy, setBusy] = useState(false);
  // ref fields want a picker pool — one shared items fetch, only when needed
  const wantsRef = specs.some((f) => f.kind === "ref" || (f.kind === "array" && f.items === "ref"));
  const [pool, setPool] = useState(null);
  useEffect(() => {
    if (!wantsRef || pool !== null) return;
    api("/api/items").then((r) => setPool(r?.items ?? r ?? [])).catch(() => setPool([]));
  }, [wantsRef, pool]);
  const dirty = specs.some((f) => draft[f.name] !== undefined && draft[f.name] !== fieldDraftValue(f));
  const save = async () => {
    const patch = {};
    for (const f of specs) {
      const d = draft[f.name];
      if (d === undefined || d === fieldDraftValue(f)) continue;
      try { patch[f.name] = fieldPatchValue(f, d); }
      catch (e) { toast(`${f.name}: ${e.message}`); return; }
      if (patch[f.name] === undefined) { toast(`${f.name}: value required`); return; }
    }
    if (!Object.keys(patch).length) return;
    setBusy(true);
    try {
      await post(`/api/items/${itemId}/fields`, patch);
      onSaved();
    } catch (e) { toast(e.message); } finally { setBusy(false); }
  };
  return html`
    <div class="d-flex flex-column gap-1">
      ${specs.map((f) => html`<${FieldCell} key=${f.name} f=${f}
        value=${draft[f.name] ?? fieldDraftValue(f)}
        onInput=${(v) => setDraft({ ...draft, [f.name]: v })} pool=${pool} />`)}
      <div class="d-flex gap-2 justify-content-end">
        <button class="btn btn-sm btn-outline-secondary" onClick=${onClose}>${"cancel"}</button>
        <button class="btn btn-sm btn-primary" disabled=${busy || !dirty} onClick=${save}>${busy ? "saving…" : "save"}</button>
      </div>
    </div>`;
};

/**
 * One layout entry — the widget body plus, when the entry is editable, the
 * dashed-underline affordance and the click-to-edit popover. `variant`
 * "chip" draws the header's badge form; "inline" the strip/section form.
 */
export const PackField = ({ entry, itemId, fields, onChanged, variant = "inline", span }) => {
  const [open, setOpen] = useState(false);
  // TE-0665: a {block} entry names a kernel block, not a field — the
  // block renderer lands with the page-from-blocks task (TE-0666)
  if (!entry || entry.block !== undefined) return null;
  const lbl = entryLabel(entry);
  const icon = entry.icon !== undefined ? html`<${FieldIcon} name=${entry.icon} />` : null;
  const editable = entry.editable === true;
  // markdown draws block content — its wrappers are divs, not spans
  const Tag = entry.widget === "markdown" ? "div" : "span";
  // the header draws every entry as a chip — the widget only picks the
  // text (date → relative, range → "a → b"); sections/strip use FieldBody
  const body = variant === "chip"
    ? html`<${Tag} class="pk-f-inner">${icon}<span class="badge text-bg-${toneVariant(entry.tone)} pk-chip">${lbl ? `${lbl}: ` : ""}${plainText(entry)}</span></${Tag}>`
    : html`<${Tag} class="pk-f-inner">${icon}${lbl && entry.widget !== "chip" ? html`<span class="pk-lbl">${lbl}</span>` : null}<${FieldBody} entry=${entry} /></${Tag}>`;
  return html`<${Tag} class=${`pk-f${editable ? " pk-edit" : ""}`}
    style=${span ? `grid-column:span ${span}` : undefined}
    title=${editable ? "click to edit" : lbl || entry.name}
    onClick=${editable ? (e) => { e.stopPropagation(); setOpen((o) => !o); } : undefined}>
    ${body}
    ${open && editable && html`
      <span class="pk-popwrap" onClick=${(e) => e.stopPropagation()}>
        <span class="pk-pop-back" onClick=${() => setOpen(false)} />
        <span class="pk-pop card"><${FieldPopover}
          itemId=${itemId} specs=${entrySpecs(entry, fields)}
          onSaved=${() => { setOpen(false); onChanged?.(); }}
          onClose=${() => setOpen(false)} /></span>
      </span>`}
  </span>`;
};

/** layout.header — chips beside the title, next to the status badge.
 *  TE-0666: a {block} entry delegates to renderBlock — the item page
 *  draws the kernel block there (anchor blocks return null and draw at
 *  their page anchors instead). */
export const PackHeaderChips = ({ entries, itemId, fields, onChanged, renderBlock }) => {
  const items = (entries ?? []).map((e) =>
    e?.block !== undefined
      ? (renderBlock?.(e.block) ?? null)
      : html`<${PackField} key=${e.fields?.join("+") ?? e.name} entry=${e}
        itemId=${itemId} fields=${fields} onChanged=${onChanged} variant="chip" />`,
  ).filter((n) => n !== null && n !== undefined && n !== false);
  if (!items.length) return null;
  return html`<span class="d-inline-flex align-items-center gap-1 flex-wrap pk-header">
    ${items}
  </span>`;
};

/** layout.strip — one band under the title, styled like the waits-on bar. */
export const PackStrip = ({ entries, st, itemId, fields, onChanged, renderBlock }) => {
  const items = (entries ?? []).map((e) =>
    e?.block !== undefined
      ? (renderBlock?.(e.block) ?? null)
      : html`<${PackField} key=${e.fields?.join("+") ?? e.name} entry=${e}
        itemId=${itemId} fields=${fields} onChanged=${onChanged} />`,
  ).filter((n) => n !== null && n !== undefined && n !== false);
  if (!items.length) return null;
  return html`<div class="chain st-${st} pk-strip">
    ${items}
  </div>`;
};

/** layout.sections — each field section a <details class="sec"> like
 *  Notes/Thoughts. TE-0666: the page iterates the resolved sections in
 *  order and hands each pack section here; a bare string names a kernel
 *  section block the page draws itself. A {block} field entry delegates
 *  to renderBlock — the kernel block draws inside the section's grid. */
export const PackSections = ({ sections, itemId, fields, onChanged, renderBlock }) => {
  const items = (sections ?? []).filter((s) => typeof s === "object" && s !== null);
  if (!items.length) return null;
  return html`${items.map((s) => {
    const lbl = pickLang(s.label) || s.id;
    const hint = pickLang(s.hint);
    return html`<details key=${s.id} class="sec pk-sec" open=${s.open === true ? "" : undefined}>
      <summary><span class="caret"></span><b>${lbl}</b>${hint ? html`<span class="text-secondary small">${hint}</span>` : null}</summary>
      <div class="sec-bd">
        <div class=${s.columns ? "pk-grid" : "d-flex flex-column gap-2"}
          style=${s.columns ? `grid-template-columns:repeat(${s.columns},minmax(0,1fr))` : undefined}>
          ${(s.fields ?? []).map((e) => e?.block !== undefined
            ? (renderBlock?.(e.block) ?? null)
            : html`<${PackField} key=${e.fields?.join("+") ?? e.name} entry=${e}
              itemId=${itemId} fields=${fields} onChanged=${onChanged}
              span=${e.span} />`)}
        </div>
      </div>
    </details>`;
  })}`;
};

// TE-0641 / G2 — the one Gantt control every pack screen shares. The
// kernel view builder (src/core/pack/view.ts) answers a gantt view as
// bars (start/end ISO, a `milestone` flag on end-only points, dated
// `points`, the Clock's `date_flags` and edge-nested `children`),
// optional group_by `bands`, finish-to-start `links` and the
// `unscheduled` list. This control draws all of it: a day/week/month
// time axis, a today line, phase-coloured bars with a late mark from the
// bar flags, milestone diamonds, dependency arrows, band headers and
// per-node folds — plus the unscheduled rows under the chart. A click on
// a bar or a row opens the item through onOpen.
//
// Only the rows near the viewport mount — the TE-0568 windowing rule —
// through a fixed-height row slice (GANTT_ROW_H). Under an Arabic UI the
// axis runs right to left: isRtl() flips the position math itself, so the
// flip also holds in the fake DOM the mount tests use (no layout needed).
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { html } from "./html.js";
import { isRtl, lang, t, tk } from "../i18n.js";
import { useFoldState } from "./fold.js";
import { StatusBadge } from "./badges.js";

export const GANTT_ROW_H = 26; // px — teamengage.css holds the same number
const GANTT_FIRST = 40; // rows mounted before the first scroll check
const GANTT_OVERSCAN = 8;
const GANTT_MAX_TICKS = 60;
const DAY_MS = 86_400_000;

/** The zoom ids the axis control offers, in order — labels come from i18n. */
export const GANTT_ZOOMS = ["day", "week", "month"];
const ZOOM_LABEL = { day: "ganttDay", week: "ganttWeek", month: "ganttMonth" };

/* ---- the time axis ---------------------------------------------------- */

const dayFloor = (ms) => Math.floor(ms / DAY_MS) * DAY_MS;
// ISO weeks start on Monday — getUTCDay 0 is Sunday
const weekFloor = (ms) => {
  const d = dayFloor(ms);
  return d - ((new Date(d).getUTCDay() + 6) % 7) * DAY_MS;
};
const monthFloor = (ms) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const dayStep = (ms, n) => ms + n * DAY_MS;
const monthStep = (ms, n) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1);
};

// unitMs approximates one step so a huge range picks a coarser jump —
// month lengths vary, the estimate only bounds the tick count
const ZOOM_SPEC = {
  day: { floor: dayFloor, step: dayStep, unitMs: DAY_MS, jumps: [1, 7, 30], fmt: { day: "numeric", month: "short" } },
  week: { floor: weekFloor, step: dayStep, unitMs: 7 * DAY_MS, jumps: [7, 28, 91], fmt: { day: "numeric", month: "short" } },
  month: { floor: monthFloor, step: monthStep, unitMs: 30 * DAY_MS, jumps: [1, 3, 6, 12], fmt: { month: "short", year: "numeric" } },
};

/**
 * Axis ticks for [t0, t1] at a zoom — aligned to the unit boundary and
 * capped at GANTT_MAX_TICKS by widening the step (day → week → month
 * jumps; week → 4/13 weeks; month → quarter/half/year). Labels follow the
 * UI language through Intl, so Arabic mounts get Arabic month names.
 */
export const ganttTicks = (t0, t1, zoomId, locale) => {
  const spec = ZOOM_SPEC[zoomId] ?? ZOOM_SPEC.day;
  let jump = spec.jumps[spec.jumps.length - 1];
  for (const j of spec.jumps) {
    if ((t1 - spec.floor(t0)) / (spec.unitMs * j) <= GANTT_MAX_TICKS) {
      jump = j;
      break;
    }
  }
  const fmt = new Intl.DateTimeFormat(locale || "en", spec.fmt);
  const ticks = [];
  for (let m = spec.floor(t0); m <= t1; m = spec.step(m, jump)) ticks.push({ ms: m, label: fmt.format(m) });
  return ticks;
};

/* ---- bars -------------------------------------------------------------- */

const parse = (iso) => (iso === undefined ? Number.NaN : Date.parse(iso));

/** Every date a bar carries, recursively — the axis range reads these plus `now`. */
const barDates = (b, out) => {
  for (const d of [parse(b.start), parse(b.end)]) if (!Number.isNaN(d)) out.push(d);
  for (const p of b.points ?? []) {
    const d = parse(p.date);
    if (!Number.isNaN(d)) out.push(d);
  }
  for (const c of b.children ?? []) barDates(c, out);
};

const countBars = (bars) => (bars ?? []).reduce((n, b) => n + 1 + countBars(b.children), 0);

// the finish edge a dep arrow leaves — end, else start, else the last point
const linkFromMs = (b) => parse(b.end ?? b.start ?? b.points?.[b.points.length - 1]?.date);
// the start edge a dep arrow enters — start, else end, else the first point
const linkToMs = (b) => parse(b.start ?? b.end ?? b.points?.[0]?.date);

/**
 * The visible rows in display order: band headers interleaved with bars,
 * a folded bar keeps its own row but its children drop out. Each row gets
 * its absolute index — the same index positions it in both columns and
 * gives the link overlay its y coordinates.
 */
const flatRows = (bands, bars, isOpen) => {
  const out = [];
  const walk = (list, depth) => {
    for (const b of list ?? []) {
      out.push({ bar: b, depth });
      if (isOpen(b.id)) walk(b.children, depth + 1);
    }
  };
  if (bands !== undefined) {
    for (const band of bands) {
      out.push({ band: band.band, count: countBars(band.bars), depth: 0 });
      walk(band.bars, 0);
    }
  } else {
    walk(bars, 0);
  }
  return out.map((r, index) => ({ ...r, index }));
};

const barTitle = (b) => {
  const span = b.milestone === true ? `◆ ${b.end ?? ""}` : `${b.start ?? ""} → ${b.end ?? ""}`;
  return `${b.id} — ${b.title} (${span})`;
};
const pointTitle = (p) => `${tk("ganttMilestone")} — ${p.label ?? p.date}`;

/* ---- cells ------------------------------------------------------------- */

const LabelCell = ({ r, folds, onOpen }) => {
  const top = `${r.index * GANTT_ROW_H}px`;
  const b = r.bar;
  if (b === undefined)
    return html`<div class="te-gantt-cell te-gantt-label te-gantt-band-label" style=${{ top }}>
      <span class="te-gantt-band-name">${r.band}</span><span class="te-gantt-band-n">${r.count}</span>
    </div>`;
  const kids = b.children ?? [];
  const shut = !folds.isOpen(b.id);
  return html`<div class="te-gantt-cell te-gantt-label" style=${{ top, paddingInlineStart: `${0.25 + r.depth * 1.1}rem` }}
    onClick=${() => onOpen?.(b.id)}>
    ${kids.length
      ? html`<button type="button" class="btn btn-sm btn-link p-0 te-gantt-fold"
          title=${shut ? t("expand") : t("collapse")}
          onClick=${(e) => { e.stopPropagation(); folds.setOpen(b.id, shut); }}>${shut ? "▸" : "▾"}</button>`
      : html`<span class="te-gantt-dot text-secondary px-1">·</span>`}
    <a href=${"#/item/" + b.id} class="te-view-link" onClick=${(e) => { e.preventDefault(); e.stopPropagation(); onOpen?.(b.id); }}>${b.id}</a>
    <span class="te-gantt-title" title=${b.title}>${b.title}</span>
    <${StatusBadge} status=${b.status} type=${b.type} />
  </div>`;
};

const TrackCell = ({ r, pos, onOpen }) => {
  const b = r.bar;
  const top = `${r.index * GANTT_ROW_H}px`;
  if (b === undefined) return html`<div class="te-gantt-trackrow te-gantt-band-track" style=${{ top }} />`;
  const s = parse(b.start);
  const e = parse(b.end);
  const flags = b.date_flags ?? [];
  return html`<div class="te-gantt-trackrow" style=${{ top }} data-id=${b.id}>
    ${!Number.isNaN(s) && !Number.isNaN(e)
      ? html`<span class=${`te-gantt-bar te-gantt-ph-${b.phase ?? "none"}`} data-id=${b.id}
          style=${pos.box(s, e)} title=${barTitle(b)} onClick=${() => onOpen?.(b.id)}>
          ${flags.length > 0 && html`<b class="te-gantt-late" title=${`${tk("ganttFlags")}: ${flags.join(", ")}`}>⚑</b>`}
        </span>`
      : !Number.isNaN(e)
        ? html`<span class="te-gantt-ms" data-id=${b.id} style=${pos.at(e)}
            title=${`${b.id} — ${tk("ganttMilestone")} ${b.end ?? ""}`} onClick=${() => onOpen?.(b.id)} />`
        : !Number.isNaN(s)
          ? html`<span class=${`te-gantt-bar te-gantt-open te-gantt-ph-${b.phase ?? "none"}`} data-id=${b.id}
              style=${pos.boxToEdge(s)} title=${barTitle(b)} onClick=${() => onOpen?.(b.id)}>
              ${flags.length > 0 && html`<b class="te-gantt-late" title=${`${tk("ganttFlags")}: ${flags.join(", ")}`}>⚑</b>`}
            </span>`
          : ""}
    ${(b.points ?? []).map((p, i) => {
      const d = parse(p.date);
      return Number.isNaN(d) ? "" : html`<span key=${i} class="te-gantt-ms te-gantt-point" style=${pos.at(d)} title=${pointTitle(p)} />`;
    })}
  </div>`;
};

/* ---- the control --------------------------------------------------------- */

/**
 * The shared Gantt control. `bars` are the root bars (edge-nested through
 * `children`); `bands` replaces them when the view groups. `links` are
 * finish-to-start pairs by bar id; `unscheduled` lists the dateless rows
 * under the chart. `now` pins "today" (tests); `foldKey` namespaces the
 * remembered folds; `onOpen(id)` opens an item.
 */
export const GanttChart = ({ bars, bands, links, unscheduled, onOpen, foldKey = "gantt", now }) => {
  const rtl = isRtl();
  const [zoom, setZoom] = useState("day");
  const folds = useFoldState(foldKey);
  const [win, setWin] = useState({ from: 0, to: GANTT_FIRST });
  const winRef = useRef(win);
  const scrollRef = useRef(null);
  const live = useRef(null);

  const nowMs = useMemo(() => (now === undefined ? Date.now() : typeof now === "number" ? now : Date.parse(now)), [now]);
  const rows = useMemo(() => flatRows(bands, bars, folds.isOpen), [bands, bars, folds.folds]);
  const rowOf = useMemo(() => {
    const m = new Map();
    for (const r of rows) if (r.bar !== undefined) m.set(r.bar.id, r);
    return m;
  }, [rows]);

  // the axis covers every bar date and today, padded a little on both ends
  const { t0, t1 } = useMemo(() => {
    const ds = [nowMs];
    for (const b of bars ?? []) barDates(b, ds);
    for (const band of bands ?? []) for (const b of band.bars ?? []) barDates(b, ds);
    let lo = Math.min(...ds);
    let hi = Math.max(...ds);
    if (hi - lo < DAY_MS) {
      lo -= 7 * DAY_MS;
      hi += 14 * DAY_MS;
    }
    const pad = Math.max(DAY_MS, (hi - lo) * 0.04);
    return { t0: lo - pad, t1: hi + pad };
  }, [bars, bands, nowMs]);
  const span = t1 - t0 || DAY_MS;

  // physical left% for a timestamp — RTL runs the axis right to left
  const X = (ms) => {
    const pct = ((ms - t0) / span) * 100;
    return rtl ? 100 - pct : pct;
  };
  const pos = {
    at: (ms) => ({ left: `${X(ms)}%` }),
    box: (a, b) => {
      const x1 = X(a);
      const x2 = X(b);
      return { left: `${Math.min(x1, x2)}%`, width: `${Math.abs(x2 - x1)}%` };
    },
    // an open bar (start, no end) runs from its start to the chart's
    // far edge — the te-gantt-open gradient fades the open side
    boxToEdge: (a) => {
      const x = X(a);
      const edge = rtl ? 0 : 100;
      return { left: `${Math.min(x, edge)}%`, width: `${Math.abs(edge - x)}%` };
    },
  };

  const locale = lang();
  const ticks = useMemo(() => ganttTicks(t0, t1, zoom, locale), [t0, t1, zoom, locale]);

  // windowing — same rule as Windowed (TE-0568): only the slice mounts;
  // fixed row height makes the slice a pure index computation
  const count = rows.length;
  live.current = { count };
  const recenter = () => {
    const el = scrollRef.current;
    const L = live.current;
    if (!el || !L || !L.count) return;
    const vh = typeof el.clientHeight === "number" ? el.clientHeight : 0;
    if (vh <= 0) return; // no layout yet (the fake DOM) — the first window stands
    const top = typeof el.scrollTop === "number" ? el.scrollTop : 0;
    let from = Math.max(0, Math.floor(top / GANTT_ROW_H) - GANTT_OVERSCAN);
    let to = Math.min(L.count, Math.ceil((top + vh) / GANTT_ROW_H) + GANTT_OVERSCAN);
    const min = Math.min(GANTT_FIRST, L.count);
    if (to - from < min) {
      from = Math.max(0, Math.min(from, L.count - min));
      to = Math.min(L.count, from + min);
    }
    const cur = winRef.current;
    if (from !== cur.from || to !== cur.to) setWin({ from, to });
  };
  useEffect(() => {
    recenter();
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof el.addEventListener !== "function") return;
    const on = () => recenter();
    el.addEventListener("scroll", on);
    if (typeof addEventListener === "function") addEventListener("resize", on);
    on();
    return () => {
      el.removeEventListener("scroll", on);
      if (typeof removeEventListener === "function") removeEventListener("resize", on);
    };
    // recenter reads live.current — the first-render closure stays correct
  }, []);

  const w = (() => {
    const f = Math.min(win.from, count);
    const tt = Math.min(win.to, count);
    return tt > f ? { from: f, to: tt } : { from: 0, to: Math.min(GANTT_FIRST, count) };
  })();
  winRef.current = w;
  const slice = rows.slice(w.from, w.to);
  const totalH = Math.max(count * GANTT_ROW_H, GANTT_ROW_H);

  // finish-to-start arrows — only links whose two endpoints sit on
  // visible rows draw; a folded-away endpoint drops its arrow
  const arrows = (links ?? []).flatMap((l) => {
    const fa = rowOf.get(l.from);
    const ta = rowOf.get(l.to);
    if (!fa || !ta) return [];
    const x1 = X(linkFromMs(fa.bar));
    const x2 = X(linkToMs(ta.bar));
    if (Number.isNaN(x1) || Number.isNaN(x2)) return [];
    const y1 = fa.index * GANTT_ROW_H + GANTT_ROW_H / 2;
    const y2 = ta.index * GANTT_ROW_H + GANTT_ROW_H / 2;
    const mid = (x1 + x2) / 2;
    const dir = x2 >= mid ? 1 : -1;
    return [
      html`<path key=${`l:${l.from}:${l.to}`} class="te-gantt-link" data-from=${l.from} data-to=${l.to}
        d=${`M ${x1} ${y1} L ${mid} ${y1} L ${mid} ${y2} L ${x2} ${y2}`} vector-effect="non-scaling-stroke" />`,
      html`<path key=${`t:${l.from}:${l.to}`} class="te-gantt-link-tip"
        d=${`M ${x2} ${y2} L ${x2 - dir * 1.4} ${y2 - 3.2} L ${x2 - dir * 1.4} ${y2 + 3.2} Z`} />`,
    ];
  });

  const rowKey = (r) => (r.bar !== undefined ? r.bar.id : `band:${r.band}`);
  return html`<div class=${`te-gantt${rtl ? " te-gantt-rtl" : ""}`}>
    <div class="te-gantt-axis">
      <div class="te-gantt-axis-label"></div>
      <div class="te-gantt-axis-track">
        ${ticks.map((tick) => html`<span key=${tick.ms} class="te-gantt-tick" data-ms=${tick.ms} style=${pos.at(tick.ms)}>${tick.label}</span>`)}
      </div>
      <span class="te-gantt-zoom btn-group btn-group-sm" role="group" title=${tk("ganttZoom")}>
        ${GANTT_ZOOMS.map((z) => html`<button key=${z} type="button" data-zoom=${z}
          class=${`btn ${zoom === z ? "btn-secondary" : "btn-outline-secondary"}`}
          onClick=${() => setZoom(z)}>${tk(ZOOM_LABEL[z])}</button>`)}
      </span>
    </div>
    <div class="te-gantt-scroll" ref=${scrollRef}>
      <div class="te-gantt-main">
        <div class="te-gantt-labels" style=${{ height: `${totalH}px` }}>
          ${slice.map((r) => html`<${LabelCell} key=${rowKey(r)} r=${r} folds=${folds} onOpen=${onOpen} />`)}
        </div>
        <div class="te-gantt-tracks" style=${{ height: `${totalH}px` }}>
          ${ticks.map((tick) => html`<i key=${tick.ms} class="te-gantt-gridline" style=${pos.at(tick.ms)} />`)}
          ${slice.map((r) => html`<${TrackCell} key=${rowKey(r)} r=${r} pos=${pos} onOpen=${onOpen} />`)}
          <svg class="te-gantt-links" viewBox=${`0 0 100 ${totalH}`} preserveAspectRatio="none" aria-hidden="true">${arrows}</svg>
          <div class="te-gantt-today" style=${pos.at(nowMs)} title=${tk("ganttToday")}></div>
        </div>
      </div>
    </div>
    ${(unscheduled ?? []).length > 0 && html`<div class="te-gantt-unsched">
      <div class="te-gantt-unsched-hd">${tk("ganttUnscheduled")}<span class="te-gantt-band-n">${unscheduled.length}</span></div>
      ${unscheduled.map((r) => html`<div key=${r.id} class="te-gantt-unsched-row" data-id=${r.id} onClick=${() => onOpen?.(r.id)}>
        <a href=${"#/item/" + r.id} class="te-view-link" onClick=${(e) => { e.preventDefault(); e.stopPropagation(); onOpen?.(r.id); }}>${r.id}</a>
        <span class="te-gantt-title" title=${r.title}>${r.title}</span>
        <${StatusBadge} status=${r.status} type=${r.type} />
      </div>`)}
    </div>`}
  </div>`;
};

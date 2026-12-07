// TE-0629 — the today screen: the Focus "what do I do now" list. The
// pack view's filter vocabulary is equality-only and PackViewSpec has no
// sort, so the screen does the date math the acceptance asks for on the
// rows /api/view/today already returns:
//
//   overdue      — due before today (local day)
//   due today    — due lands on today's local day
//   doing        — status in_progress
//   waiting 3d+  — status waiting and untouched for more than 3 days
//
// A row lands in the first group it qualifies for (overdue → due today →
// doing → waiting), so nothing prints twice; done and dropped rows never
// reach the list — the human closed them. The waiting age reads the
// row's `updated` stamp: the index keeps no per-status timestamp, so an
// edit after the wait began resets the count — the same caveat the
// waiting screen carries.
//
// The daemon serves this file read-only at /api/view-screen/today and
// the web dynamic-imports it, so it is one self-contained ES module —
// no imports. Everything it renders comes through the `kit` prop
// (web/kit/index.js).

const DAY_MS = 24 * 60 * 60 * 1000;
const WAITING_DAYS = 3;

// local midnight — "today" is the reader's day, not UTC's
const dayStart = (t) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const parseTime = (v) => {
  if (v === null || v === undefined || v === "") return undefined;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? undefined : t;
};

// the haystack the shared grammar searches — id, title, status, the
// declared column values and the two dates the groups read
const rowHay = (n) =>
  [
    n.id,
    n.title,
    n.status,
    n.type,
    n.updated,
    ...Object.values(n.values ?? {})
      .flatMap((v) => (Array.isArray(v) ? v : [v]))
      .map((v) => (v === null || v === undefined ? "" : String(v))),
  ]
    .filter((x) => x !== undefined && x !== null && x !== "")
    .join(" ");

// the whole screen closes over the kit it was built with — the host
// hands one stable kit object, so the components below are created once
// and keep their hook state across renders
const buildScreen = (kit) => {
  const {
    html,
    useState,
    useMemo,
    SmartSearch,
    GridHeader,
    GridRow,
    viewSpec,
    ViewRowActions,
    loadSearch,
    saveSearch,
    matchSearch,
    queryWords,
    t,
    tk,
  } = kit;

  // a declared column's cell type: status prints the badge, the small
  // enums print chips, everything else text
  const cellOf = (key) =>
    key === "status" ? "state" : key === "role" || key === "size" ? "chip" : "text";

  const TodayScreen = ({ data, onOpen, reload }) => {
    const viewId = data?.view?.id ?? "today";
    const searchKey = `view:${viewId}`;
    const [q, setQ] = useState(() => loadSearch(searchKey));
    const setQuery = (v) => {
      setQ(v);
      saveSearch(searchKey, v);
    };

    const rows = useMemo(() => data?.rows ?? [], [data]);
    const now = Date.now();
    const todayStart = dayStart(now);
    const todayEnd = todayStart + DAY_MS;
    const waitingCutoff = now - WAITING_DAYS * DAY_MS;

    // bucket the open rows — first match wins so a row prints once
    const groups = useMemo(() => {
      const out = { overdue: [], due: [], doing: [], waiting: [] };
      for (const r of rows) {
        if (r.status === "done" || r.status === "dropped") continue;
        const dueTs = parseTime(r.values?.due);
        const touchedTs = parseTime(r.updated ?? r.created);
        if (dueTs !== undefined && dueTs < todayStart) out.overdue.push(r);
        else if (dueTs !== undefined && dueTs < todayEnd) out.due.push(r);
        else if (r.status === "in_progress") out.doing.push(r);
        else if (r.status === "waiting" && touchedTs !== undefined && touchedTs < waitingCutoff)
          out.waiting.push(r);
      }
      // inside a bucket: due soonest first, waiting longest first, the
      // rest by id — the same deterministic order the view engine gives
      const byDue = (a, b) => {
        const da = parseTime(a.values?.due) ?? Number.MAX_SAFE_INTEGER;
        const db = parseTime(b.values?.due) ?? Number.MAX_SAFE_INTEGER;
        return da === db ? String(a.id).localeCompare(String(b.id), undefined, { numeric: true }) : da - db;
      };
      const byTouched = (a, b) => {
        const ta = parseTime(a.updated ?? a.created) ?? Number.MAX_SAFE_INTEGER;
        const tb = parseTime(b.updated ?? b.created) ?? Number.MAX_SAFE_INTEGER;
        return ta === tb ? String(a.id).localeCompare(String(b.id), undefined, { numeric: true }) : ta - tb;
      };
      out.overdue.sort(byDue);
      out.due.sort(byDue);
      out.doing.sort(byDue);
      out.waiting.sort(byTouched);
      return out;
    }, [rows]);

    const spec = viewSpec?.(viewId);
    const declared = (spec?.columns?.length ? spec.columns : ["status", "for", "role", "size", "due"]).map(
      (c) => (typeof c === "string" ? { key: c } : c),
    );

    const columns = [
      { key: "id", cell: "ref", width: 76, label: "ID" },
      { key: "title", cell: "text", width: "rest", label: capFirst(tk("item")) },
      ...declared.map((c) => ({ ...c, cell: cellOf(c.key), label: columnLabel(c.key) })),
      { key: "_acts", cell: "custom", width: 96, label: "", render: ({ row }) => html`<${ViewRowActions} row=${row} reload=${reload} />` },
    ];

    // the row object a GridRow reads: values lifted to top level where a
    // cell looks (same trick the plans screen uses)
    const gridRowOf = (r) => {
      const row = { ...r };
      for (const [k, v] of Object.entries(r.values ?? {})) if (row[k] === undefined) row[k] = v;
      return row;
    };

    const words = queryWords(q);
    const inView = useMemo(() => {
      const all = [...groups.overdue, ...groups.due, ...groups.doing, ...groups.waiting];
      if (!words.length) return all;
      const mctx = { hay: rowHay };
      return all.filter((r) => matchSearch(gridRowOf(r), q, mctx));
    }, [groups, q]);
    const queryHits = useMemo(() => {
      if (!words.length) return [];
      const mctx = { hay: rowHay };
      return inView.filter((r) => matchSearch(gridRowOf(r), q, mctx));
    }, [inView, q]);

    // keep each bucket's order but drop the rows the query hides
    const shown = (list) => {
      if (!words.length) return list;
      const keep = new Set(inView.map((r) => r.id));
      return list.filter((r) => keep.has(r.id));
    };

    const section = (key, label, list, note) => {
      const rowsShown = shown(list);
      if (!rowsShown.length) return null;
      return html`<div key=${key}>
        <div
          class="te-today-group"
          style=${{
            display: "flex",
            alignItems: "baseline",
            gap: "0.5rem",
            height: "2rem",
            padding: "0 0.75rem",
            fontSize: "0.8rem",
            fontWeight: 600,
            color: "var(--bs-secondary-color)",
            borderBottom: "1px solid var(--bs-border-color-translucent)",
          }}
        >
          ${label}<span style=${{ fontWeight: 400, fontSize: "0.75rem" }}>${rowsShown.length}${note ? ` · ${note}` : ""}</span>
        </div>
        ${rowsShown.map((r) => html`<${GridRow} key=${r.id} columns=${columns} row=${gridRowOf(r)} onOpen=${onOpen} />`)}
      </div>`;
    };

    const total = groups.overdue.length + groups.due.length + groups.doing.length + groups.waiting.length;
    return html`
      <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <h2 class="h4 mb-0 me-2">${t("today", "اليوم")}</h2>
        <${SmartSearch}
          refresh=${reload}
          query=${q}
          onQuery=${setQuery}
          storageKey=${searchKey}
          pool=${rows}
          placeholder=${tk("filterRows")}
          onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)}
        />
        <span class="text-secondary small ms-auto">${total} ${t("for today", "اليوم")}</span>
      </div>
      <div class="card card-body py-1 dense">
        <${GridHeader} columns=${columns} />
        ${section("overdue", t("overdue", "متأخر"), groups.overdue)}
        ${section("due", t("due today", "مستحق اليوم"), groups.due)}
        ${section("doing", t("doing", "قيد التنفيذ"), groups.doing)}
        ${section(
          "waiting",
          t("waiting 3+ days", "انتظار +3 أيام"),
          groups.waiting,
          t("untouched", "بلا تحديث"),
        )}
        ${!inView.length && html`<div class="text-secondary py-2">${words.length ? tk("noRowsMatch") : t("nothing for today — inbox zero", "لا شيء لليوم — صفر وارد")}</div>`}
      </div>`;
  };

  return TodayScreen;
};

const columnLabel = (key) => {
  const s = String(key ?? "").replaceAll("_", " ");
  return s ? s[0].toUpperCase() + s.slice(1) : s;
};
const capFirst = (s) => {
  const v = String(s ?? "");
  return v ? v[0].toUpperCase() + v.slice(1) : v;
};

let built = null;
export default function TodayScreen(props) {
  if (built?.kit !== props.kit) built = { kit: props.kit, Comp: buildScreen(props.kit) };
  const Comp = built.Comp;
  return props.kit
    ? props.kit.html`<${Comp} data=${props.data} onOpen=${props.onOpen} reload=${props.reload} />`
    : null;
}

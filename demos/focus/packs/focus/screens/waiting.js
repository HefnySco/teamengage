// TE-0629 — the waiting screen: every item parked on someone else,
// longest wait first. The view's own filter already keeps status
// waiting; PackViewSpec has no sort key, so the screen orders the rows
// itself — the acceptance's "waiting items by age".
//
// Age reads the row's `updated` stamp: the index keeps no per-status
// timestamp, so an edit after the wait began resets the count. That is
// the same approximation the today screen's 3-day rule uses, and it is
// the honest one the data allows.
//
// The daemon serves this file read-only at /api/view-screen/waiting and
// the web dynamic-imports it, so it is one self-contained ES module —
// no imports. Everything it renders comes through the `kit` prop
// (web/kit/index.js).

const DAY_MS = 24 * 60 * 60 * 1000;

const parseTime = (v) => {
  if (v === null || v === undefined || v === "") return undefined;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? undefined : t;
};

// days since the stamp, rounded down — "6d"; under a day reads hours
const ageText = (v, now) => {
  const t = parseTime(v);
  if (t === undefined) return "—";
  const ms = Math.max(0, now - t);
  const days = Math.floor(ms / DAY_MS);
  if (days > 0) return `${days}d`;
  const hours = Math.floor(ms / (60 * 60 * 1000));
  return hours > 0 ? `${hours}h` : `${Math.floor(ms / 60000)}m`;
};

// the haystack the shared grammar searches — id, title, status, the
// declared column values and the stamp the age reads
const rowHay = (n) =>
  [
    n.id,
    n.title,
    n.status,
    n.type,
    n.updated,
    n.values?.for,
    n.values?.role,
    n.values?.size,
    n.values?.due,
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

  // a declared column's cell type: the small enums print chips,
  // everything else text; `for` is a plain name so text
  const cellOf = (key) => (key === "role" || key === "size" ? "chip" : "text");

  const WaitingScreen = ({ data, onOpen, reload }) => {
    const viewId = data?.view?.id ?? "waiting";
    const searchKey = `view:${viewId}`;
    const [q, setQ] = useState(() => loadSearch(searchKey));
    const setQuery = (v) => {
      setQ(v);
      saveSearch(searchKey, v);
    };

    const now = Date.now();
    const rows = useMemo(() => data?.rows ?? [], [data]);

    // longest wait first — the stamp that never moved is the oldest;
    // a missing stamp sinks to the bottom rather than faking an age
    const sorted = useMemo(
      () =>
        [...rows].sort((a, b) => {
          const ta = parseTime(a.updated ?? a.created);
          const tb = parseTime(b.updated ?? b.created);
          if (ta === undefined && tb === undefined)
            return String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
          if (ta === undefined) return 1;
          if (tb === undefined) return -1;
          return ta === tb
            ? String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
            : ta - tb;
        }),
      [rows],
    );

    const spec = viewSpec?.(viewId);
    const declared = (spec?.columns?.length
      ? spec.columns
      : ["for", "role", "size", "due", "updated"]
    ).map((c) => (typeof c === "string" ? { key: c } : c));

    const columns = [
      { key: "id", cell: "ref", width: 76, label: "ID" },
      { key: "title", cell: "text", width: "rest", label: capFirst(tk("item")) },
      { key: "_age", cell: "custom", width: 56, label: t("age", "العمر"), render: ({ row }) => html`<span class="te-grid-chip">${ageText(row.updated ?? row.created, now)}</span>` },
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
      if (!words.length) return sorted;
      const mctx = { hay: rowHay };
      return sorted.filter((r) => matchSearch(gridRowOf(r), q, mctx));
    }, [sorted, q]);
    const queryHits = useMemo(() => {
      if (!words.length) return [];
      const mctx = { hay: rowHay };
      return inView.filter((r) => matchSearch(gridRowOf(r), q, mctx));
    }, [inView, q]);

    return html`
      <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <h2 class="h4 mb-0 me-2">${t("waiting", "انتظار")}</h2>
        <${SmartSearch}
          refresh=${reload}
          query=${q}
          onQuery=${setQuery}
          storageKey=${searchKey}
          pool=${rows}
          placeholder=${tk("filterRows")}
          onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)}
        />
        <span class="text-secondary small ms-auto">${inView.length} / ${rows.length} ${t("waiting", "انتظار")}</span>
      </div>
      <div class="card card-body py-1 dense">
        <${GridHeader} columns=${columns} />
        ${inView.map((r) => html`<${GridRow} key=${r.id} columns=${columns} row=${gridRowOf(r)} onOpen=${onOpen} />`)}
        ${!inView.length && html`<div class="text-secondary py-2">${words.length ? tk("noRowsMatch") : t("nothing is waiting", "لا شيء ينتظر")}</div>`}
      </div>`;
  };

  return WaitingScreen;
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
export default function WaitingScreen(props) {
  if (built?.kit !== props.kit) built = { kit: props.kit, Comp: buildScreen(props.kit) };
  const Comp = built.Comp;
  return props.kit
    ? props.kit.html`<${Comp} data=${props.data} onOpen=${props.onOpen} reload=${props.reload} />`
    : null;
}

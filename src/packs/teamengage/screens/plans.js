// TE-0579 / PS5 — the plans screen: the plan forest on the screen kit,
// rebuilt on the shared grid rows (TE-0621 / PG4). The daemon serves
// this file read-only at /api/view-screen/plans and the web
// dynamic-imports it, so it is one self-contained ES module — no
// imports. Everything it renders comes through the `kit` prop
// (web/kit/index.js): SmartSearch owns the query box and grammar,
// SortSeg/SORTS the order control, useFoldState the remembered folds,
// GridHeader/GridRow draw the aligned columns the pack's view declares
// (web/kit/grid.js — a "custom" cell lets the screen own fold, kind, id,
// title, problems and actions) and ViewRowActions the
// approve/approve-parts/graph/star/delete set — the same controls the
// generic views mount. Under each open plan the found-problems group
// (extras: found_here) lists, after the original parts, the problems the
// plan found that are not already its parts — each with "found by".
// TE-0622 / PG5 adds the is:problems filter: a toolbar button toggles the
// shared grammar word, a done plan with an open problem stays in view,
// each plan's original parts fold into one summary line with a 'show
// parts' link while the found problems show in full, and a 'Not in any
// plan' group (the view's loose: problems rows) lists the parentless
// problems — its rows offer 'file under plan…' through the reparent
// action. The
// model is the plans page from before TE-0544 (git show
// 848daa8^:web/app.js, section Plans): roots newest first, tasks before
// sub-plans under each plan, roots open and sub-plans folded at start, a
// remembered done-plans toggle, archive finished in view, one status
// mark per row.

const byId = (a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true });

// a node carrying a plan state is a container — the same mark the state
// cell reads to print the plan chip; every other row is a leaf part
const isPlanNode = (n) => n.plan_state !== undefined;

// the pack's two closed phases are the finished marks (dropped sits on
// closed); a row with no phase falls back to the stored status names.
// TE-0656 / D-0044: a row carrying a derived status answers finished
// from it — the stored phase no longer speaks for it
const FINISHED_PHASES = new Set(["done", "closed"]);
const isFinishedRow = (n) => {
  if (n.derived_status !== undefined)
    return n.derived_status === "done" || n.derived_status === "dropped";
  return (
    FINISHED_PHASES.has(n.phase) ||
    (n.phase === undefined && (n.status === "done" || n.status === "dropped"))
  );
};

// one declared column value → text; a resolved view ref prints name [id]
const isViewRef = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.ref === "string";
const valueText = (v) => {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return v.map(valueText).join(", ");
  if (typeof v === "object")
    return isViewRef(v) ? `${v.name ?? v.ref} [${v.id ?? v.ref}]` : JSON.stringify(v);
  return String(v);
};

const isEmptyValue = (v) =>
  v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

// a column with one value (or none) on every row in view tells the
// reader nothing — it leaves the grid entirely, so project: teamengage
// and an empty tier never print a cell per row. The set reads the rows
// in view (the same set Enter and archive use), never the finished
// plans hidden behind the done-plans toggle.
const quietColumns = (rows) => {
  const out = new Set();
  const list = rows ?? [];
  if (list.length < 2) return out;
  const keys = new Set(list.flatMap((n) => Object.keys(n.values ?? {})));
  for (const k of keys) {
    const seen = new Set(
      list.map((n) => JSON.stringify(isEmptyValue(n.values?.[k]) ? null : n.values[k])),
    );
    if (seen.size === 1) out.add(k);
  }
  return out;
};

// the haystack the shared grammar searches — id, title, status, kind,
// claim, domains, deps and every declared column value
const rowHay = (n) =>
  [
    n.id,
    n.title,
    n.status,
    n.derived_status,
    n.type,
    n.phase,
    n.project,
    n.legacy_id,
    n.source,
    n.claim?.holder,
    n.claim?.machine,
    ...(n.domains ?? []).flatMap((d) => [`#${d}`, d]),
    ...(n.depends_on ?? []),
    ...Object.values(n.values ?? {})
      .flatMap((v) => (Array.isArray(v) ? v : [v]))
      .map(valueText),
  ]
    .filter((x) => x !== undefined && x !== null && x !== "")
    .join(" ");

// the plans view's declared columns when the pack spec cannot be read —
// the same list pack.yaml's views.plans carries, so the screen still
// lines up on an older kit that has no viewSpec
const FALLBACK_COLUMNS = [
  { key: "problems", cell: "problems", width: 96 },
  { key: "domains", cell: "domains", width: 200, max: 2 },
  { key: "derived_status", cell: "state", width: 112 },
  { key: "progress", cell: "progress", width: 150 },
  { key: "tier", cell: "chip", width: 80, hide_below: 1100 },
];

// a header label out of a column key — plan_state → "Plan state"
const columnLabel = (key) => {
  const s = String(key ?? "").replaceAll("_", " ");
  return s ? s[0].toUpperCase() + s.slice(1) : s;
};
const capFirst = (s) => {
  const v = String(s ?? "");
  return v ? v[0].toUpperCase() + v.slice(1) : v;
};

// the whole screen closes over the kit it was built with — the host hands
// one stable kit object, so the components below are created once and keep
// their hook state across renders (a component type rebuilt per render
// would remount every row and drop the per-row action state)
const buildScreen = (kit) => {
  const {
    html,
    useState,
    useMemo,
    SmartSearch,
    SortSeg,
    SORTS,
    useFoldState,
    useFolders,
    useFolderFilter,
    itemInFolderFilter,
    clearFolderFilter,
    GridHeader,
    GridRow,
    viewSpec,
    ViewRowActions,
    RowQuickActions,
    ItemKindIcon,
    FolderItemCheck,
    folderDragProps,
    loadSearch,
    saveSearch,
    matchSearch,
    queryWords,
    post,
    confirmDialog,
    promptDialog,
    toast,
    itemStore,
    t,
    tk,
    tt,
  } = kit;

  // a plan counts fully completed when it and every descendant sit on a
  // finished mark — the hide applies to root rows only, like the old page
  const fullyCompleted = (n, seen = new Set()) => {
    if (seen.has(n.id)) return false;
    seen.add(n.id);
    return (
      isFinishedRow(n) &&
      (n.children ?? []).every((child) =>
        isPlanNode(child) ? fullyCompleted(child, seen) : isFinishedRow(child),
      )
    );
  };

  const PlansScreen = ({ data, onOpen, reload }) => {
    const viewId = data?.view?.id ?? "plans";
    const searchKey = `view:${viewId}`;
    const { data: folderData } = useFolders();
    const folderFilter = useFolderFilter();
    const [q, setQ] = useState(() => loadSearch(searchKey));
    const [showDone, setShowDoneState] = useState(() => loadSearch("te.plans.done") === "1");
    const [sort, setSortState] = useState(() => loadSearch("te.plans.sort"));
    const fold = useFoldState(viewId);
    // PG5: the plans whose original parts the user unfolded while
    // is:problems folds them into the summary line — in-memory like the
    // fold choices are not (a reload re-folds, same as a fresh visit)
    const [partsOpen, setPartsOpen] = useState(() => new Set());
    const effSort = SORTS[sort] ? sort : "created-desc";
    const setShowDone = (v) => {
      setShowDoneState(v);
      saveSearch("te.plans.done", v ? "1" : "");
    };
    const setSort = (v) => {
      setSortState(v);
      saveSearch("te.plans.sort", v);
    };

    const allRoots = useMemo(() => data?.roots ?? [], [data]);
    // the forest with each node's children in screen order — under a plan,
    // leaf parts first in id order, then sub-plans in the chosen order;
    // the roots themselves sort by the same control (created-desc = newest
    // plan first by default)
    const forest = useMemo(() => {
      const cmp = (a, b) => {
        const ap = isPlanNode(a);
        const bp = isPlanNode(b);
        if (ap !== bp) return ap ? 1 : -1;
        return ap ? SORTS[effSort](a, b) : byId(a, b);
      };
      const prep = (nodes) =>
        (nodes ?? [])
          .slice()
          .sort(cmp)
          .map((n) => ({ ...n, children: prep(n.children) }));
      return prep(allRoots);
    }, [allRoots, effSort]);

    const parentOf = useMemo(() => {
      const m = new Map();
      const walk = (nodes, parent) => {
        for (const n of nodes ?? []) {
          if (parent !== undefined) m.set(n.id, parent);
          walk(n.children, n.id);
        }
      };
      walk(allRoots);
      return m;
    }, [allRoots]);
    const byIdMap = useMemo(
      () => new Map([...parentOf].map(([id, p]) => [id, { parent: p }])),
      [parentOf],
    );

    const words = queryWords(q);
    // PG5: the is:problems grammar word — the toolbar button toggles it;
    // while it is in the query the screen folds parts and lists the
    // loose problems after the plans
    const problemsOn = words.includes("is:problems");
    // a node matches when it or any descendant hits the shared grammar —
    // ancestors stay so the match is reachable; in:<plan> walks the parent
    // chain through byIdMap
    const matchSet = useMemo(() => {
      if (!words.length) return null;
      const set = new Set();
      const mctx = { hay: rowHay, byId: byIdMap };
      const mark = (n) => {
        let m = matchSearch({ ...n, parent: parentOf.get(n.id) }, q, mctx);
        for (const child of n.children ?? []) if (mark(child)) m = true;
        if (m) set.add(n.id);
        return m;
      };
      forest.forEach(mark);
      return set;
    }, [forest, q, parentOf, byIdMap]);
    const subtreeMatches = (n) => (matchSet ? matchSet.has(n.id) : true);

    const everyNode = useMemo(() => {
      const out = [];
      const walk = (nodes) => {
        for (const n of nodes ?? []) {
          out.push(n);
          walk(n.children);
        }
      };
      walk(forest);
      return out;
    }, [forest]);

    const folderActive =
      folderFilter && (folderFilter.page === viewId || folderFilter.page === `v/${viewId}`)
        ? folderFilter
        : null;
    const folderRoots = useMemo(
      () =>
        folderActive
          ? forest.filter((r) => itemInFolderFilter(folderData, folderActive, r.id))
          : forest,
      [forest, folderActive, folderData],
    );
    const visible = useMemo(
      () =>
        folderRoots.filter(
          // is:problems keeps a finished plan whose problems are still
          // open — the done-plans toggle does not gate the filter
          (r) => (showDone || problemsOn || !fullyCompleted(r)) && (!words.length || subtreeMatches(r)),
        ),
      [folderRoots, showDone, problemsOn, words.length, matchSet],
    );

    // the nodes the current root filters leave in view — Enter's single hit,
    // the archive set and the quiet columns all read this set
    const viewNodes = useMemo(() => {
      const out = [];
      const walk = (n) => {
        out.push(n);
        const kids = n.children ?? [];
        (words.length ? kids.filter(subtreeMatches) : kids).forEach(walk);
      };
      visible.forEach(walk);
      return out;
    }, [visible, words.length, matchSet]);
    const quiet = useMemo(() => quietColumns(viewNodes), [viewNodes]);

    // Enter opens the item when the query hits exactly one node
    const queryHits = useMemo(() => {
      if (!words.length) return [];
      const mctx = { hay: rowHay, byId: byIdMap };
      return viewNodes.filter((n) => matchSearch({ ...n, parent: parentOf.get(n.id) }, q, mctx));
    }, [viewNodes, q, parentOf, byIdMap]);

    // every node that sits on a finished mark — the archive set
    const finished = useMemo(
      () => viewNodes.filter((n) => isFinishedRow(n) && !n.archived).map((n) => n.id),
      [viewNodes],
    );
    const titleOf = useMemo(() => new Map(everyNode.map((n) => [n.id, n.title])), [everyNode]);

    // every node's descendant ids — the found group lists only problems
    // that are not already parts of the plan
    const descendantIds = useMemo(() => {
      const m = new Map();
      const walk = (n) => {
        const ids = new Set();
        const stack = [...(n.children ?? [])];
        for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
          if (ids.has(c.id)) continue;
          ids.add(c.id);
          stack.push(...(c.children ?? []));
        }
        m.set(n.id, ids);
        (n.children ?? []).forEach(walk);
      };
      forest.forEach(walk);
      return m;
    }, [forest]);

    // ---- is:problems (PG5) -------------------------------------------------
    //
    // every open problem the forest's found lists or the view's loose
    // rows carry — the toolbar count. found already holds each problem
    // once per plan (found_here plus problem parts), so the id set
    // dedupes what plan_problems would double-count across plans
    const openProblemIds = useMemo(() => {
      const ids = new Set();
      for (const n of everyNode)
        for (const f of n.found ?? [])
          if (!isFinishedRow({ status: f.status })) ids.add(f.id);
      for (const l of data?.loose ?? []) if (!isFinishedRow(l)) ids.add(l.id);
      return ids;
    }, [everyNode, data]);

    // the loose problems the live query keeps — is:problems already
    // drops the finished ones, other words narrow further
    const looseInView = useMemo(() => {
      if (!problemsOn) return [];
      const mctx = { hay: rowHay, byId: byIdMap };
      return (data?.loose ?? []).filter((r) => matchSearch(r, q, mctx));
    }, [data, problemsOn, q, byIdMap]);

    // the toolbar button toggles the grammar word itself — the search
    // box shows 'is:problems' and every is: rule applies
    const toggleProblems = () => {
      const rest = queryWords(q).filter((w) => w !== "is:problems");
      const next = problemsOn ? rest.join(" ") : [...rest, "is:problems"].join(" ");
      setQ(next);
      saveSearch(searchKey, next);
    };
    const toggleParts = (id) => {
      const next = new Set(partsOpen);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setPartsOpen(next);
    };

    // 'file under plan…' on a loose problem — the same reparent action
    // the item page's parent field posts; a reload moves the row under
    // the plan (it is no longer loose)
    const fileUnderPlan = async (row) => {
      const v = await promptDialog(`${row.id} — ${t("file under plan…", "إيداع تحت خطة…")}`, {
        label: tk("plan"),
        placeholder: "TE-0000",
      });
      if (v === null) return;
      const parent = String(v).trim().toUpperCase();
      if (!parent) return;
      try {
        await itemStore.action(row.id, "reparent", { parent });
      } catch (e) {
        toast(e.message);
        return;
      }
      reload?.();
    };

    // roots open and sub-plans folded at start; an explicit fold choice
    // (remembered by useFoldState) wins, and a live search opens the path
    const openOf = (n, depth) => fold.folds[n.id] ?? (depth === 0 || words.length > 0);
    const toggleFold = (n, depth) => fold.setOpen(n.id, !openOf(n, depth));
    // the problems chip opens the plan — it never folds one shut
    const openPlan = (n, depth) => {
      if (!openOf(n, depth)) fold.setOpen(n.id, true);
    };
    const planIds = useMemo(() => everyNode.filter(isPlanNode).map((n) => n.id), [everyNode]);
    const expandAll = () => fold.setAll(planIds.map((id) => [id, true]));
    const collapseAll = () => fold.setAll(planIds.map((id) => [id, false]));

    const archiveFinished = async () => {
      if (!finished.length) return;
      const names = finished.map((id) => `${id} — ${titleOf.get(id) ?? ""}`).join("\n");
      if (
        !(await confirmDialog(tt`archive ${finished.length} finished item(s) in view?`, names, {
          ok: `archive ${finished.length}`,
        }))
      )
        return;
      const r = await post("/api/batch", { op: "archive", ids: finished }).catch((e) => {
        toast(e.message);
        return null;
      });
      if (!r) return;
      toast(
        r.skipped?.length
          ? tt`skipped ${r.skipped.length} — ${r.skipped.map((s) => `${s.id} (${s.reason})`).join(", ")}`
          : tt`archived ${r.done.length}`,
        r.skipped?.length ? "danger" : "success",
      );
      reload?.();
    };

    const c = { words, openOf, toggleFold, openPlan, subtreeMatches, onOpen, reload };

    // ---- the grid ----------------------------------------------------------
    //
    // columns = the screen's own furniture (fold, kind, id, title, actions)
    // around the columns the pack's view declares. The problems column is
    // the screen's own cell: it shows the open count and opens the plan's
    // found group — the declared "problems" cell type maps onto it here.
    // A declared column that is quiet on the rows in view leaves the grid.

    const spec = viewSpec?.(viewId);
    const declaredColumns = (spec?.columns?.length ? spec.columns : FALLBACK_COLUMNS)
      .map((col) => (typeof col === "string" ? { key: col, cell: "text" } : { ...col }))
      .map((col) => ({ label: columnLabel(col.key), ...col }))
      .filter((col) => !quiet.has(col.key));

    // the row object a GridRow reads: the node plus the declared column
    // values lifted to top level where a cell looks (tier lives only in
    // values; progress keeps the tree's own leaf count)
    const gridRowOf = (node, depth) => {
      const row = { ...node, _depth: depth };
      for (const [k, v] of Object.entries(node.values ?? {})) if (row[k] === undefined) row[k] = v;
      return row;
    };

    const foldCell = ({ row }) => {
      if (!isPlanNode(row))
        return html`<span
          class="te-grid-fold"
          style=${{ width: "1rem", textAlign: "center", flex: "none" }}
          >·</span
        >`;
      const open = c.openOf(row, row._depth);
      return html`<span
        class="te-grid-fold"
        style=${{ width: "1rem", textAlign: "center", flex: "none", cursor: "pointer" }}
        title=${open ? t("collapse") : t("expand")}
        onClick=${(e) => {
          e.stopPropagation(); // fold, don't open the item
          c.toggleFold(row, row._depth);
        }}
        >${open ? "▾" : "▸"}</span
      >`;
    };

    const idCell = ({ row }) =>
      html`<a
        href=${"#/item/" + row.id}
        class="id text-nowrap te-view-link"
        title=${row.id}
        style=${{ overflow: "hidden", textOverflow: "ellipsis" }}
        onClick=${(e) => {
          e.preventDefault();
          e.stopPropagation();
          c.onOpen(row.id);
        }}
        >${row.id}</a
      >`;

    const titleCell = ({ row }) => {
      const foundBy = row._foundBy;
      return html`<${FolderItemCheck} i=${row} /><span
          class=${`te-grid-text te-grid-clamp${isPlanNode(row) ? " fw-semibold" : ""}`}
          title=${row.title ?? ""}
          >${row.title}</span
        ><${RowQuickActions} row=${row} />${
          foundBy?.length
            ? html`<span
                style=${{
                  color: "var(--bs-danger-text-emphasis)",
                  fontSize: "0.75rem",
                  whiteSpace: "nowrap",
                  flex: "none",
                }}
                >${t("found by", "وجد بواسطة")} ${foundBy.join(", ")}</span
              >`
            : null
        }${
          // PG5: a loose problem's row offers 'file under plan…' — it
          // sets the parent through the reparent action, then reloads
          row._loose
            ? html`<button
                type="button"
                class="btn btn-sm btn-outline-secondary"
                style=${{ flex: "none", fontSize: "0.75rem", whiteSpace: "nowrap" }}
                onClick=${(e) => {
                  e.stopPropagation();
                  fileUnderPlan(row);
                }}
                >${t("file under plan…", "إيداع تحت خطة…")}</button
              >`
            : null
        }`;
    };

    // the problems column: the open count as a chip — a click opens the
    // plan so its found group shows; no open problems, no click
    const problemsCell = ({ row }) => {
      const p = row.plan_problems ?? row.problems;
      const open = p?.open ?? 0;
      const done = p?.done ?? 0;
      if (!p || open + done === 0) return html`<span class="text-secondary">·</span>`;
      if (open === 0)
        return html`<span class="plan-chip ps-done" title=${`${done} done`}>${done} done</span>`;
      return html`<span
        class="plan-chip ps-problem clickable"
        title=${`${open} open problem${open === 1 ? "" : "s"} — open the plan`}
        onClick=${(e) => {
          e.stopPropagation();
          c.openPlan(row, row._depth);
        }}
        >! ${open} open</span
      >`;
    };

    const columns = [
      { key: "_fold", cell: "custom", width: 16, label: "", render: foldCell },
      {
        key: "_kind",
        cell: "custom",
        width: 16,
        label: "",
        render: ({ row }) => html`<${ItemKindIcon} i=${row} />`,
      },
      { key: "id", cell: "custom", width: 76, label: "ID", render: idCell },
      {
        key: "title",
        cell: "custom",
        width: "rest",
        label: capFirst(tk("plan")),
        render: titleCell,
      },
      ...declaredColumns.map((col) =>
        col.cell === "problems" ? { ...col, cell: "custom", render: problemsCell } : col,
      ),
      {
        key: "_acts",
        cell: "custom",
        // the star and graph sit beside the title; this track keeps up to
        // four right-hand icon buttons visible
        width: 124,
        label: "",
        render: ({ row }) => html`<${ViewRowActions} row=${row} reload=${reload} omit=${["star", "graph"]} />`,
      },
    ];

    // ---- found problems ----------------------------------------------------

    // the problems a plan found that are not already its parts — the
    // group's "NOT IN ITS ORIGINAL PARTS" rule; foundParts is the full
    // set, foundInView keeps only the rows the live query hits
    const foundParts = (node) => {
      const list = node.found;
      if (!list?.length) return [];
      const parts = descendantIds.get(node.id);
      return parts?.size ? list.filter((f) => !parts.has(f.id)) : list;
    };
    const foundInView = (node) => {
      const rows = foundParts(node);
      if (!words.length) return rows;
      const mctx = { hay: rowHay, byId: byIdMap };
      return rows.filter((f) => matchSearch({ ...f, parent: node.id }, q, mctx));
    };
    const isDoneFound = (f) => isFinishedRow({ status: f.status });

    const foundGroupHeader = (node, depth, found, hiddenDone = 0) => {
      const done = found.filter(isDoneFound).length;
      const open = found.length - done;
      return html`<div
        key=${`${node.id}/__found`}
        class="te-found-group"
        style=${{
          display: "flex",
          alignItems: "center",
          gap: "0.5rem",
          height: "2rem",
          paddingLeft: `${0.75 + depth * 1.25}rem`,
          paddingRight: "0.75rem",
          background: "var(--bs-danger-bg-subtle)",
          color: "var(--bs-danger-text-emphasis)",
          borderBottom: "1px solid var(--bs-danger-border-subtle)",
          fontSize: "0.75rem",
          fontWeight: 600,
          letterSpacing: "0.02em",
        }}
      >
        ${t("found during this plan", "مشكلات وُجدت أثناء هذه الخطة")}<span
          style=${{ fontWeight: 400, color: "var(--bs-secondary-color)" }}
          >${[
            open ? tt`${open} open` : "",
            done ? tt`${done} done` : "",
            hiddenDone ? tt`${hiddenDone} done (hidden)` : "",
          ]
            .filter(Boolean)
            .join(" · ")}</span
        >
      </div>`;
    };

    const foundRowVdom = (plan, f, depth) => {
      const row = {
        id: f.id,
        type: f.type,
        title: f.title,
        status: f.status,
        domains: [],
        _depth: depth,
        _foundBy: f.found_by,
      };
      const gr = html`<${GridRow}
        key=${`${plan.id}/${f.id}`}
        class="plan-li te-found-row"
        columns=${columns}
        row=${row}
        depth=${depth}
        onOpen=${c.onOpen}
        rowProps=${folderDragProps(row)}
      />`;
      // a done problem is dimmed — history inside the plan's story
      return isFinishedRow(row)
        ? html`<div key=${`${plan.id}/${f.id}-dim`} class="te-found-done" style=${{ opacity: 0.6 }}>
            ${gr}
          </div>`
        : gr;
    };

    // PG5: the folded original parts — one summary line ('5 original
    // parts · 4 done') with a 'show parts' link that unfolds them for
    // this plan; while unfolded the same line offers 'hide parts'
    const partsSummaryLine = (node, depth) => {
      const kids = node.children ?? [];
      if (!kids.length) return null;
      const done = kids.filter(isFinishedRow).length;
      const open = partsOpen.has(node.id);
      return html`<div
        key=${`${node.id}/__parts`}
        class="te-parts-summary"
        style=${{
          display: "flex",
          alignItems: "center",
          gap: "0.5rem",
          height: "2rem",
          paddingLeft: `${1.75 + depth * 1.25}rem`,
          paddingRight: "0.75rem",
          fontSize: "0.85rem",
          color: "var(--bs-secondary-color)",
          borderBottom: "1px solid var(--bs-border-color-translucent)",
        }}
      >
        <span style=${{ color: "var(--bs-tertiary-color)" }}>▸</span>
        ${kids.length} ${
          kids.length === 1
            ? t("original part", "جزء أصلي")
            : t("original parts", "أجزاء أصلية")
        } · ${
          done === kids.length
            ? t("all done", "الكل منجز")
            : `${done} ${t("done", "منجز")}`
        }
        <a
          href="#"
          style=${{ fontSize: "0.75rem" }}
          onClick=${(e) => {
            e.preventDefault();
            e.stopPropagation();
            toggleParts(node.id);
          }}
          >${open ? t("hide parts", "إخفاء الأجزاء") : t("show parts", "إظهار الأجزاء")}</a
        >
      </div>`;
    };

    // one node's grid rows: the row itself, then — while the plan is
    // open — its parts first and the found group last. Under is:problems
    // the original parts fold into the summary line; the parts the query
    // still keeps (the ones that are problems themselves) show in full
    const rowsFor = (node, depth) => {
      const out = [
        html`<${GridRow}
          key=${node.id}
          class="plan-li"
          columns=${columns}
          row=${gridRowOf(node, depth)}
          depth=${depth}
          onOpen=${c.onOpen}
          rowProps=${folderDragProps(node)}
        />`,
      ];
      if (!isPlanNode(node) || !c.openOf(node, depth)) return out;
      const kids = node.children ?? [];
      const partsShown = problemsOn && partsOpen.has(node.id);
      // the summary line stays while the parts are unfolded — its link
      // then reads 'hide parts'
      if (problemsOn) {
        const summary = partsSummaryLine(node, depth);
        if (summary) out.push(summary);
      }
      const shown =
        partsShown || !c.words.length ? kids : kids.filter(c.subtreeMatches);
      for (const child of shown) out.push(...rowsFor(child, depth + 1));
      const found = foundInView(node);
      if (found.length) {
        const all = foundParts(node);
        const hiddenDone = all.filter(isDoneFound).length - found.filter(isDoneFound).length;
        out.push(foundGroupHeader(node, depth + 1, found, hiddenDone));
        for (const f of found) out.push(foundRowVdom(node, f, depth + 1));
      }
      return out;
    };

    // a loose problem's grid row — the same columns; _loose marks it so
    // the title cell offers 'file under plan…'
    const looseRowVdom = (f) => {
      const row = { ...f, _depth: 0, _loose: true };
      return html`<${GridRow}
        key=${`loose/${f.id}`}
        class="plan-li te-loose-row"
        columns=${columns}
        row=${row}
        depth=${0}
        onOpen=${c.onOpen}
        rowProps=${folderDragProps(row)}
      />`;
    };

    // group_by: project — the project prints once in a group header, and
    // only when the rows in view hold more than one project
    const specGroupBy = spec?.group_by;
    const rowGroups = useMemo(() => {
      if (specGroupBy !== "project") return [{ project: undefined, rows: visible }];
      const order = [];
      const map = new Map();
      for (const r of visible) {
        const p = r.project ?? r.values?.project ?? "";
        if (!map.has(p)) {
          map.set(p, []);
          order.push(p);
        }
        map.get(p).push(r);
      }
      return order.length > 1
        ? order.map((p) => ({ project: p, rows: map.get(p) }))
        : [{ project: undefined, rows: visible }];
    }, [visible, specGroupBy]);

    return html`
      <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <h2 class="h4 mb-0 me-2">${tk("plans")}</h2>
        <${SmartSearch}
          refresh=${reload}
          query=${q}
          onQuery=${setQ}
          storageKey=${searchKey}
          pool=${everyNode}
          placeholder=${tk("searchPlansTasks")}
          onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)}
        >
          ${
            finished.length > 0 &&
            html`<button
              type="button"
              class="btn btn-sm btn-outline-secondary"
              title=${tk("archiveEveryFinished")}
              onClick=${archiveFinished}
            >
              ${tk("archiveFinished")} ${finished.length}
            </button>`
          }
          <button
            type="button"
            class="btn btn-sm ${problemsOn ? "btn-danger" : "btn-outline-danger"}"
            title=${t(
              "only the plans with open problems, plus the problems in no plan",
              "الخطط التي لها مشكلات مفتوحة فقط، والمشكلات التي ليست في خطة",
            )}
            onClick=${toggleProblems}
          >! ${t("open problems", "مشكلات مفتوحة")} · ${openProblemIds.size}${
            problemsOn ? " ×" : ""
          }</button>
          <button
            type="button"
            class="btn btn-sm ${showDone ? "btn-primary" : "btn-outline-secondary"}"
            title=${tk("alsoFinishedPlans")}
            onClick=${() => setShowDone(!showDone)}
          >${showDone ? "–" : "+"} ${tk("donePlans")}</button>
          <${SortSeg}
            eff=${effSort}
            onSort=${setSort}
            title=${tk("orderPlans")}
            fields=${[
              ["created", "created"],
              ["completion", "done %"],
              ["size", "size"],
            ]}
          />
          <span class="btn-group btn-group-sm" role="group">
            <button type="button" class="btn btn-outline-secondary" onClick=${expandAll}>${tk("expandAll")}</button>
            <button type="button" class="btn btn-outline-secondary" onClick=${collapseAll}>${tk("collapseAll")}</button>
          </span>
        </${SmartSearch}>
        ${
          folderActive &&
          html`<button
            class="btn btn-sm btn-outline-info py-0"
            title=${folderActive.label}
            onClick=${clearFolderFilter}
          >
            ${folderActive.label} ×
          </button>`
        }
        <span class="text-secondary small ms-auto"
          >${visible.length} of ${forest.length} ${tk("plans")}${
            problemsOn
              ? ` · ${openProblemIds.size} ${t("open problems", "مشكلات مفتوحة")} · ${looseInView.length} ${t(
                  "outside any plan",
                  "خارج أي خطة",
                )}`
              : ""
          }</span
        >
      </div>
      <div class="card card-body py-1 dense">
        <${GridHeader} columns=${columns} />
        ${rowGroups.map(
          (g) =>
            html`<div key=${g.project ?? "_all"}>
              ${
                g.project !== undefined &&
                html`<div
                  class="te-project-group"
                  style=${{
                    display: "flex",
                    alignItems: "center",
                    gap: "0.5rem",
                    height: "1.75rem",
                    padding: "0 0.75rem",
                    fontSize: "0.75rem",
                    color: "var(--bs-secondary-color)",
                    borderBottom: "1px solid var(--bs-border-color-translucent)",
                  }}
                >
                  ${t("project", "المشروع")} <b>${g.project || "—"}</b> · ${g.rows.length}
                  ${tk("plans")}
                </div>`
              }
              ${g.rows.flatMap((r) => rowsFor(r, 0))}
            </div>`,
        )}
        ${
          // PG5: the loose problems — no parent and no found_by — get
          // their own group after the plans while is:problems is on
          problemsOn &&
          looseInView.length > 0 &&
          html`<div
              class="te-loose-group"
              style=${{
                display: "flex",
                alignItems: "center",
                gap: "0.625rem",
                height: "2rem",
                marginTop: "0.75rem",
                padding: "0 0.75rem",
                background: "var(--bs-danger-bg-subtle)",
                color: "var(--bs-danger-text-emphasis)",
                borderTop: "1px solid var(--bs-border-color)",
                borderBottom: "1px solid var(--bs-danger-border-subtle)",
                fontSize: "0.75rem",
                fontWeight: 600,
                letterSpacing: "0.02em",
              }}
            >
              ${t("not in any plan", "ليست في أي خطة")}<span
                style=${{ fontWeight: 400, color: "var(--bs-secondary-color)" }}
                >· ${t(
                  "problems with no parent and no found by link — pick a plan to file them under",
                  "مشكلات بلا أب وبلا رابط وُجدت بواسطة — اختر خطة لإيداعها تحتها",
                )}</span
              >
            </div>
            ${looseInView.map((f) => looseRowVdom(f))}`
        }
        ${
          !visible.length &&
          !looseInView.length &&
          html`<div class="text-secondary py-2">
            ${tk("noPlans")}${words.length ? ` — ${tk("noRowsMatch")}` : ""}
          </div>`
        }
      </div>`;
  };

  return PlansScreen;
};

let built = null;
export default function PlansScreen(props) {
  if (built?.kit !== props.kit) built = { kit: props.kit, Comp: buildScreen(props.kit) };
  const Comp = built.Comp;
  return props.kit
    .html`<${Comp} data=${props.data} onOpen=${props.onOpen} reload=${props.reload} />`;
}

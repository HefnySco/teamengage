// TE-0579 / PS5 — the plans screen: the plan forest on the screen kit.
// The daemon serves this file read-only at /api/view-screen/plans and the
// web dynamic-imports it, so it is one self-contained ES module — no
// imports. Everything it renders comes through the `kit` prop
// (web/kit/index.js): SmartSearch owns the query box and grammar,
// SortSeg/SORTS the order control, useFoldState the remembered folds,
// RowBadges the claim/dep/domain/plan-chip/progress furniture and
// ViewRowActions the approve/approve-parts/graph/star/delete set — the
// same controls the generic views mount. The model is the plans page
// from before TE-0544 (git show 848daa8^:web/app.js, section Plans):
// roots newest first, tasks before sub-plans under each plan, roots open
// and sub-plans folded at start, a remembered done-plans toggle, archive
// finished in view, one status mark per row.

const byId = (a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true });

// a node carrying a plan state is a container — the same mark RowBadges
// reads to print the plan chip; every other row is a leaf part
const isPlanNode = (n) => n.plan_state !== undefined;

// the pack's two closed phases are the finished marks (dropped sits on
// closed); a row with no phase falls back to the stored status names
const FINISHED_PHASES = new Set(["done", "closed"]);
const isFinishedRow = (n) =>
  FINISHED_PHASES.has(n.phase) ||
  (n.phase === undefined && (n.status === "done" || n.status === "dropped"));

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

// columns the badge row already prints — domains and the depends_on
// arrows (the blocking relation's field in this pack); every other
// declared column still gets a chip unless it is quiet
const BADGE_COLUMNS = new Set(["domains", "depends_on"]);
const isEmptyValue = (v) =>
  v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

// a column with one value (or none) on every row tells the reader
// nothing — project: teamengage and tier: — must not print a chip per row
const quietColumns = (nodes) => {
  const out = new Set();
  const list = [];
  const walk = (ns) => {
    for (const n of ns ?? []) {
      list.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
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

const valueEntries = (row, quiet) =>
  Object.entries(row.values ?? {}).filter(
    ([k, v]) => !BADGE_COLUMNS.has(k) && (!quiet || (!quiet.has(k) && !isEmptyValue(v))),
  );

// the haystack the shared grammar searches — id, title, status, kind,
// claim, domains, deps and every declared column value
const rowHay = (n) =>
  [
    n.id,
    n.title,
    n.status,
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
    RowBadges,
    ViewRowActions,
    StatusBadge,
    ItemKindIcon,
    FolderItemCheck,
    folderDragProps,
    loadSearch,
    saveSearch,
    matchSearch,
    queryWords,
    post,
    confirmDialog,
    toast,
    t,
    tk,
    tt,
  } = kit;

  // a plan row shows its plan chip and progress (RowBadges reads
  // plan_state/plan_progress); any other row shows its status once —
  // never both marks on one row
  const RowStatus = ({ node }) =>
    node.plan_state ? null : html`<${StatusBadge} status=${node.status} />`;

  const ValueCell = ({ value, onOpen }) =>
    html`<span class="d-inline-flex flex-wrap align-items-center gap-1">
      ${(Array.isArray(value) ? value : [value]).map((e, i) =>
        isViewRef(e)
          ? e.id !== undefined
            ? html`<a
                key=${i}
                href=${"#/item/" + e.id}
                class="te-view-link"
                title=${e.ref}
                onClick=${(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  onOpen?.(e.id);
                }}
                >${e.name ?? e.ref}</a
              >`
            : html`<span key=${i} class="text-secondary"
                >${e.ref} <span class="badge text-bg-warning border">unresolved</span></span
              >`
          : html`<span key=${i}>${valueText(e)}</span>`,
      )}
    </span>`;

  const PlanRow = ({ node, depth, c }) => {
    const isPlan = isPlanNode(node);
    const open = isPlan && c.openOf(node, depth);
    const kids = node.children ?? [];
    const shown = c.words.length ? kids.filter(c.subtreeMatches) : kids;
    return html`<div>
      <div
        class="d-flex align-items-center gap-2 py-1 border-bottom plan-li flex-wrap"
        style=${{ paddingLeft: `${depth * 1.25}rem`, cursor: "pointer" }}
        onClick=${() => c.onOpen(node.id)}
        ...${folderDragProps(node)}
      >
        <span
          style=${{ width: "1rem", textAlign: "center", flexShrink: 0 }}
          title=${isPlan ? (open ? t("collapse") : t("expand")) : ""}
          onClick=${(e) => {
            if (!isPlan) return;
            e.stopPropagation(); // fold, don't open the item
            c.toggleFold(node, depth);
          }}
          >${isPlan ? (open ? "▾" : "▸") : "·"}</span
        >
        <${ItemKindIcon} i=${node} />
        <${FolderItemCheck} i=${node} />
        <a
          href=${"#/item/" + node.id}
          class="id text-nowrap te-view-link"
          onClick=${(e) => {
            e.preventDefault();
            e.stopPropagation();
            c.onOpen(node.id);
          }}
          >${node.id}</a
        >
        <span class=${isPlan ? "fw-semibold" : ""}>${node.title}</span>
        <${RowStatus} node=${node} />
        <${RowBadges} row=${node} progress=${node.progress} />
        ${valueEntries(node, c.quiet).map(
          ([k, v]) =>
            html`<span key=${k} class="badge text-bg-secondary border small" title=${k}
              >${k}: <${ValueCell} value=${v} onOpen=${c.onOpen}
            /></span>`,
        )}
        <${ViewRowActions} row=${node} reload=${c.reload} />
      </div>
      ${open && shown.map((child) => html`<${PlanRow} key=${child.id} node=${child} depth=${depth + 1} c=${c} />`)}
    </div>`;
  };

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
    const quiet = useMemo(() => quietColumns(everyNode), [everyNode]);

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
          (r) => (showDone || !fullyCompleted(r)) && (!words.length || subtreeMatches(r)),
        ),
      [folderRoots, showDone, words.length, matchSet],
    );

    // the nodes the current root filters leave in view — Enter's single hit
    // and the archive set both read this set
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

    // roots open and sub-plans folded at start; an explicit fold choice
    // (remembered by useFoldState) wins, and a live search opens the path
    const openOf = (n, depth) => fold.folds[n.id] ?? (depth === 0 || words.length > 0);
    const toggleFold = (n, depth) => fold.setOpen(n.id, !openOf(n, depth));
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

    const c = { words, openOf, toggleFold, subtreeMatches, onOpen, reload, quiet };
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
        <span class="text-secondary small ms-auto">${visible.length} of ${forest.length} ${tk("plans")}</span>
      </div>
      <div class="card card-body py-1 dense">
        ${visible.map((r) => html`<${PlanRow} key=${r.id} node=${r} depth=${0} c=${c} />`)}
        ${
          !visible.length &&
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

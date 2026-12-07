// TE-0543 / SV7 — one generic screen per pack-declared view: #/v/<id>
// reads /api/view/<id> and hands the answer to the tree, list, board or
// gantt module by kind. app.js injects useApi so this module stays
// import-safe in node tests; TE-0578 / PS4 adds the pack-screen branch.
import { useMemo } from "preact/hooks";
import { html, t, tk } from "./index.js";
import { STALE_MS, parseDurMs } from "./duration.js";
import * as kitNs from "./index.js";
import * as pack from "../pack.js";
import { TreeView } from "../views/tree.js";
import { ListView } from "../views/list.js";
import { BoardView } from "../views/board.js";
import { GanttView } from "../views/gantt.js";
import { PackScreen } from "./pack-screen.js";

export const PackViewBody = ({ id, onOpen, useApi, screenLoad }) => {
  const { data, err, reload } = useApi(`/api/view/${encodeURIComponent(id)}`, [id]);
  const { data: ws } = useApi("/api/workspace", [id]);
  const searchCtx = useMemo(
    () => ({ maxAttempts: ws?.max_attempts, staleMs: parseDurMs(ws?.stale_after) ?? STALE_MS }),
    [ws?.max_attempts, ws?.stale_after],
  );
  const spec = pack.viewSpec(id);
  if (err) return html`<div class="alert alert-danger small m-2">${err.message}</div>`;
  if (!data) return html`<p class="text-secondary p-2">loading…</p>`;
  const kind = data.view?.kind;
  const generic =
    kind === "tree"
      ? html`<${TreeView} data=${data} onOpen=${onOpen} reload=${reload} searchCtx=${searchCtx} searchKey=${`view:${id}`} />`
      : kind === "list" || kind === "scorecard"
        ? html`<${ListView} data=${data} spec=${spec} onOpen=${onOpen} reload=${reload} searchCtx=${searchCtx} searchKey=${`view:${id}`} />`
        : kind === "board"
          ? html`<${BoardView} data=${data} onOpen=${onOpen} reload=${reload} searchCtx=${searchCtx} searchKey=${`view:${id}`} />`
          : kind === "gantt"
            ? html`<${GanttView} data=${data} onOpen=${onOpen} reload=${reload} searchCtx=${searchCtx} searchKey=${`view:${id}`} />`
            : html`<p class="text-secondary p-2">${tk("viewNotRendered")}</p>`;
  // TE-0578 / PS4: a view that names `screen:` renders its pack module;
  // a load or render failure falls back to the generic screen above with
  // one line naming the error
  if (!spec?.screen) return generic;
  return html`<${PackScreen} id=${id} data=${data} onOpen=${onOpen} reload=${reload} kit=${kitNs} load=${screenLoad}
    fallback=${(e) => html`<div class="m-2"><p class="alert alert-warning small mb-1">${t("the pack screen failed — showing the generic view", "فشلت شاشة الحزمة — يتم عرض العرض العام")}: ${String(e?.message ?? e)}</p>${generic}</div>`} />`;
};

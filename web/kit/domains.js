// Domain colours and the quiet domain tag, moved out of app.js: one shared
// store (refetched on demand, chips everywhere read the same map) plus
// DomainTags — the grey chip with the domain colour shrunk to a dot.
// Import-safe in node tests: the canvas colour parser no-ops without a DOM.
import { useEffect, useState } from "preact/hooks";
import { api } from "./net.js";
import { html } from "./html.js";

export const domainColors = {};
const domainListeners = new Set();
export const refreshDomains = () =>
  api("/api/domains")
    .then((rows) => {
      for (const k of Object.keys(domainColors)) delete domainColors[k];
      Object.assign(domainColors, Object.fromEntries(rows.map((r) => [r.name, r.color])));
      domainListeners.forEach((f) => f(rows));
    })
    .catch(() => {});
void refreshDomains();
export const fallbackColor = (name) => {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 55% 45%)`;
};
// the resolved chip colour — the stored one, else the hash fallback
export const domainColor = (name) => domainColors[name] ?? fallbackColor(name);
// <input type=color> needs #rrggbb — canvas resolves hsl()/named colours for us
const colorCtx = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
export const toHexColor = (css) => {
  if (!colorCtx) return css;
  colorCtx.fillStyle = "#888888";
  colorCtx.fillStyle = css;
  return colorCtx.fillStyle;
};
export function useDomains() {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    domainListeners.add(setRows);
    refreshDomains();
    return () => domainListeners.delete(setRows);
  }, []);
  return rows;
}

// quiet domain tag: grey chip, the domain colour shrunk to a 6px dot;
// pass onClick to make it a filter control (board cards + filter row)
export const DomainTags = ({ ds, onClick, active }) => {
  const shown = (ds ?? []).slice(0, 2);
  return html`<span class="d-inline-flex gap-1 align-items-center">
    ${shown.map((d) => html`<span key=${d}
      class="triage-tag ${onClick ? "clickable" : ""} ${active === d ? "on" : ""}"
      title=${onClick ? `show only #${d} (click again to clear)` : `#${d}`}
      style=${`--c:${domainColor(d)}`}
      onClick=${onClick ? (e) => { e.stopPropagation(); onClick(d); } : undefined}><i></i>${d}</span>`)}
    ${(ds ?? []).length > shown.length && html`<span class="triage-tag">+${ds.length - shown.length}</span>`}
  </span>`;
};

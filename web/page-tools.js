// The shared page toolbar parts (TE-0449): RefreshBtn and SearchBox moved
// out of app.js, plus PageToolbar that mounts them in one order — refresh
// first, search second, then the page's own controls — and matchQuery, the
// plain matcher pages with no special query grammar use. Self-contained
// like item-actions.js (no app.js import) so vitest can exercise matchQuery
// without a browser; the glyph helper moved along with the icon that needs
// it and app.js imports it back for its own icon set.
import { h } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import htm from "htm";
import { localizedHtml } from "./i18n.js";

const html = localizedHtml(htm.bind(h));

// one <path> (or several) per glyph — same inline convention as the icons in app.js
export const glyph = (paths) => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true" style="vertical-align:-.125em">
    ${paths.map((d) => html`<path d=${d} />`)}
  </svg>`;

export const RefreshIcon = () => glyph([
  "M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z",
  "M8 4.466V.534a.25.25 0 0 1 .41.192l2.36-1.966a.25.25 0 0 1 0 .384l-2.36 1.966A.25.25 0 0 1 8 4.466",
]);
// manual reload for a page — spins while the fetch is in flight; refresh() may
// bundle several useApi reloads
export const RefreshBtn = ({ refresh }) => {
  const [busy, setBusy] = useState(false);
  return html`<button class="icon-btn ${busy ? "spinning" : ""}" title="reload this page's data" disabled=${busy}
    onClick=${async () => {
      setBusy(true);
      try {
        await refresh();
      } finally {
        setBusy(false);
      }
    }}><${RefreshIcon} /></button>`;
};

// search field with a × clear button inside (the native type=search one is webkit-only)
// onEscape may return true to keep the query (e.g. it dismissed a dropdown instead)
// inputRef, when passed, lands on the input element
export const SearchBox = ({ value, onChange, onKeyDown, onEscape, inputRef, ...props }) => html`
  <span class="search-box position-relative d-inline-flex align-items-center">
    <input type="search" class="form-control form-control-sm" ...${props} ref=${inputRef} value=${value}
      onInput=${(e) => onChange(e.target.value)}
      onKeyDown=${(e) => {
        if (e.key === "Escape" && !onEscape?.()) onChange("");
        onKeyDown?.(e);
      }} />
    ${value && html`<button type="button" class="icon-btn position-absolute end-0 me-1" title="clear search" tabIndex=${-1}
      onMouseDown=${(e) => e.preventDefault()}
      onClick=${(e) => { onChange(""); e.currentTarget.previousElementSibling.focus(); }}>×</button>`}
  </span>`;

// the plain matcher for pages with no richer grammar: each word of the query
// must hit the text, case is ignored, an empty query matches all. Pages with
// a richer grammar (inbox: @agent #domain is:flag) keep their own matcher.
export const matchQuery = (text, query) => {
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = (text ?? "").toLowerCase();
  return words.every((w) => hay.includes(w));
};

// the toolbar every page mounts after its heading: refresh button first,
// search box second, then the page's own controls as children. With no
// onQuery the page has nothing to filter and only the refresh button mounts.
// `suggestions` is an optional suggestion dropdown anchored under the box;
// every other prop forwards to the search input (style, onKeyDown, onFocus, …).
// The / key puts the cursor in the box when no input has the focus; Escape
// clears the query (the SearchBox key handling above).
export const PageToolbar = ({ refresh, query, onQuery, placeholder, children, suggestions, ...searchProps }) => {
  const searchRef = useRef(null);
  useEffect(() => {
    if (!onQuery) return;
    const f = (e) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const a = document.activeElement;
      if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT" || a.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [onQuery]);
  return [
    html`<${RefreshBtn} refresh=${refresh} />`,
    onQuery &&
      html`<span class="position-relative">
        <${SearchBox} inputRef=${searchRef} placeholder=${placeholder} value=${query} onChange=${onQuery} ...${searchProps} />
        ${suggestions}
      </span>`,
    children,
  ];
};

// TE-0575 / PS1 — the screen kit: one module every screen (the generic
// views and, later, pack screens) imports for the controls they share.
// Bumped major.minor; pack screens declare the major they need (PS4).
// Nothing here imports app.js — app.js renders into the DOM at load, so
// the kit stays import-safe for node tests (the i18n.js convention).
export const KIT_VERSION = "1.8";

export * from "./html.js";
export * from "./events.js";
export * from "./net.js";
export * from "./domains.js";
export * from "./glossary.js";
export * from "./folders.js";
export * from "./kind.js";
export * from "./star.js";
export * from "./sort.js";
export * from "./icons.js";
export * from "./badges.js";
export * from "./fold.js";
export * from "./search.js";
export * from "./filter.js";
export * from "./counts.js";
export * from "./duration.js";
export * from "./grid.js";
export * from "./gantt.js";
export * from "./problems.js";
export * from "./item-fire.js";
export * from "./field-widgets.js";
export * from "./machine-source.js";
export * from "./tell-thread.js";

// the toolbar and store pieces that already lived in their own modules —
// re-exported so a screen needs this one import for the whole surface
export { glyph, RefreshBtn, SearchBox, PageToolbar, matchQuery } from "../page-tools.js";
export { initItemStore, itemStore, useItems } from "../store.js";
export { t, tk, tt, tf, lang, isRtl, onLang, pickLang, setLang } from "../i18n.js";
export { confirmDialog, promptDialog, toast } from "../dialogs.js";

// preact hooks for pack screens (TE-0578 / PS4): a screen module is served
// raw — never bundled — so it cannot import preact itself; the kit object
// the host passes carries the hooks a screen component needs
export { useState, useEffect, useMemo, useRef, useCallback, useLayoutEffect } from "preact/hooks";

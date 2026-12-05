// Fold memory for tree-like screens, modeled on the old plans page key
// te.plans.open: per-node open/closed choices persist in localStorage under
// a per-view key, so a screen's folds survive a reload. `folds` holds only
// the explicit choices — isOpen(id, fallback) answers the effective state.
import { useEffect, useState } from "preact/hooks";

const hasBrowser = typeof localStorage !== "undefined";
const foldKey = (viewId) => `te.fold.${viewId}`;
const readFolds = (key) => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

export function useFoldState(viewId, fallback = true) {
  const key = foldKey(viewId);
  const [folds, setFolds] = useState(() => (hasBrowser ? readFolds(key) : {}));
  useEffect(() => {
    setFolds(hasBrowser ? readFolds(key) : {});
  }, [key]);
  const commit = (next) => {
    setFolds(next);
    if (!hasBrowser) return;
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* storage blocked — fold state just isn't remembered */
    }
  };
  return {
    folds,
    isOpen: (id) => folds[id] ?? fallback,
    setOpen: (id, open) => commit({ ...folds, [id]: open }),
    setAll: (entries) => commit({ ...folds, ...Object.fromEntries(entries) }),
    clear: () => commit({}),
  };
}

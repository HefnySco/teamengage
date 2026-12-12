// Per-workspace top-nav preferences. The scoped key carries the encoded
// workspace name; the pre-workspace keys (te.nav.order / te.nav.hidden)
// seed each workspace on its first read and stay as the seed for
// workspaces first opened later.
const safeStorage = () => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

const parseNavList = (raw) => {
  try {
    const value = JSON.parse(raw ?? "null");
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

const parseNavValue = (raw) => {
  try {
    const value = JSON.parse(raw ?? "null");
    return typeof value === "string" && value.trim() ? value : null;
  } catch {
    return null;
  }
};

export const navPrefKey = (kind, workspace) =>
  `te.nav.${kind}.${encodeURIComponent(workspace ?? "")}`;

export function readNavPref(kind, workspace, storage) {
  const store = storage ?? safeStorage();
  if (!store) return null;
  const key = navPrefKey(kind, workspace);
  try {
    const scopedRaw = store.getItem(key);
    if (scopedRaw !== null) return parseNavList(scopedRaw);
    const legacyRaw = store.getItem(`te.nav.${kind}`);
    if (legacyRaw === null) return null;
    const legacy = parseNavList(legacyRaw);
    if (legacy !== null) {
      try {
        store.setItem(key, legacyRaw);
      } catch {
        /* the read still wins this time — the copy retries on the next load */
      }
      return legacy;
    }
  } catch {
    return null;
  }
  return null;
}

export function writeNavPref(kind, workspace, value, storage) {
  const store = storage ?? safeStorage();
  if (!store) return false;
  try {
    store.setItem(navPrefKey(kind, workspace), JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ---- first view (TE-0720) --------------------------------------------------
// A scalar nav preference names the last top-level view the human used.
// It uses the same scoped/legacy storage shape but is deliberately not an
// array, so readNavPref's list readers stay unchanged.
export function readViewPref(workspace, storage) {
  const store = storage ?? safeStorage();
  if (!store) return null;
  const key = navPrefKey("view", workspace);
  try {
    const scopedRaw = store.getItem(key);
    if (scopedRaw !== null) return parseNavValue(scopedRaw);
    const legacyRaw = store.getItem("te.nav.view");
    if (legacyRaw === null) return null;
    const legacy = parseNavValue(legacyRaw);
    if (legacy !== null) {
      try {
        store.setItem(key, legacyRaw);
      } catch {
        /* same copy-next-time behaviour as the list preferences */
      }
      return legacy;
    }
  } catch {
    return null;
  }
  return null;
}

export const writeViewPref = (workspace, view, storage) =>
  writeNavPref("view", workspace, view, storage);

const cleanRoute = (value) => {
  const text = String(value ?? "").replace(/^#\/?/, "").split("?")[0].replace(/\/+$/, "");
  return text || null;
};

/**
 * Pick the first view without touching storage or the DOM. Priority is
 * explicit link → saved view → the pack's own start view → the task
 * workspace's Needs-you inbox. A non-task workspace with no pack start view
 * still lands on the inbox as the common fallback; `reason` keeps the two
 * cases distinct for tests and diagnostics.
 */
export const firstView = ({ link, saved, packStart, taskWorkspace = true } = {}) => {
  const linked = cleanRoute(link);
  if (linked) return { view: linked, reason: "link" };
  const remembered = cleanRoute(saved);
  if (remembered) return { view: remembered, reason: "saved" };
  const packView = cleanRoute(packStart);
  if (packView) return { view: packView, reason: "pack" };
  return { view: "inbox", reason: taskWorkspace ? "task_workspace" : "fallback" };
};

/** True when the primary pack describes claimable work items. */
export const taskWorkspacePack = (p) => Boolean(p?.types?.some((t) => t.claimable));

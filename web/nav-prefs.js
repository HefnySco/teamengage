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

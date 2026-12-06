// TE-0567 / LC2 — one client copy of the workspace's item list.
//
// Before this store every /api/items caller fetched the whole list on
// every SSE event — one star click pulled 2.7 MB twice plus every other
// open page's payload. Now the store loads /api/items?archived=all once,
// keeps the workspace version, applies the {version, items, removed}
// delta a write reply carries, and pulls /api/items?since=<version> at
// most once per event burst. Pages subscribe with useItems(); optimistic
// writes go through itemStore.update() and roll back when the write fails.
import { useEffect, useMemo, useState } from "preact/hooks";

// a burst of events costs one delta read, never one per event — the same
// pace the TE-0551 inbox bus uses
const DELTA_EVENT_MS = 300;
const DELTA_MAX_WAIT_MS = 1000; // a steady stream still syncs this often
// ?since= past the end answers {full:true, version} in a few bytes — the
// cheapest way to learn the version a full list reply does not carry
const VERSION_PROBE = Number.MAX_SAFE_INTEGER;

let deps = null; // { api, onEvent } — app.js wires it once at startup
export function initItemStore(d) {
  deps = d;
}

let items = null; // every row — callers filter archived/status themselves
let byId = new Map();
let version = null; // the workspace version `items` is known to cover
let err = null;
let started = false;
let bootInflight = null;
let fullInflight = null;
let fullPending = false;
let deltaInflight = null;
let deltaAgain = false;
let deltaTimer = 0;
let deltaFirst = 0;
const subs = new Set();

const emit = () => subs.forEach((f) => f());

const setRows = (rows) => {
  items = rows;
  byId = new Map(rows.map((r) => [r.id, r]));
};

// A full reload needs a version baseline for the next delta. The probe
// runs BEFORE the list fetch so the baseline never runs ahead of the
// rows — a change landing between the two is already in the list, and a
// later delta since the baseline only ever re-applies it.
const loadFull = (knownVersion) => {
  if (!fullInflight) {
    fullInflight = (async () => {
      let v = knownVersion;
      if (v === undefined) {
        const probe = await deps.api(`/api/items?since=${VERSION_PROBE}`).catch(() => null);
        v = typeof probe?.version === "number" ? probe.version : null;
      }
      const rows = await deps.api("/api/items?archived=all");
      setRows(rows);
      if (v !== null && v !== undefined) version = v;
      err = null;
      emit();
      return rows;
    })()
      .catch((e) => {
        err = e;
        emit();
        return null;
      })
      .finally(() => {
        fullInflight = null;
        if (fullPending) {
          fullPending = false;
          loadFull();
        }
      });
  } else {
    fullPending = true; // a burst during a fetch: refetch once on settle
  }
  return fullInflight;
};

// changed rows are complete /api/items rows — replace by id; removed ids
// drop out. Order keeps the previous sequence; genuinely new ids append.
// Returns false on an empty delta so subscribers do not redraw.
const applyDeltaRows = (changed, removed) => {
  if (!items) return false;
  const next = new Map(byId);
  for (const row of changed ?? []) if (row?.id) next.set(row.id, row);
  for (const id of removed ?? []) next.delete(id);
  const out = [];
  const seen = new Set();
  for (const old of items) {
    const row = next.get(old.id);
    if (row !== undefined) {
      out.push(row);
      seen.add(old.id);
    }
  }
  for (const [id, row] of next) if (!seen.has(id)) out.push(row);
  if (out.length === items.length && out.every((r, i) => r === items[i])) return false;
  setRows(out);
  return true;
};

const fetchDelta = () => {
  if (!deps) return Promise.resolve(null);
  if (deltaInflight) {
    deltaAgain = true;
    return deltaInflight;
  }
  deltaInflight = (async () => {
    if (items === null || version === null) return loadFull();
    const d = await deps.api(`/api/items?since=${version}`);
    if (d && d.full === true) {
      // the change window forgot us — one full reload, then deltas resume
      if (typeof d.version === "number") version = d.version;
      return loadFull(version ?? undefined);
    }
    if (d && typeof d.version === "number") {
      version = d.version;
      if (applyDeltaRows(d.changed, d.removed)) emit();
      err = null;
    }
    return d;
  })()
    .catch((e) => {
      err = e;
      emit();
      return null;
    })
    .finally(() => {
      deltaInflight = null;
      if (deltaAgain) {
        deltaAgain = false;
        fetchDelta();
      }
    });
  return deltaInflight;
};

const scheduleDelta = () => {
  const now = Date.now();
  if (!deltaFirst) deltaFirst = now;
  clearTimeout(deltaTimer);
  deltaTimer = setTimeout(
    () => {
      deltaTimer = 0;
      deltaFirst = 0;
      fetchDelta();
    },
    Math.max(0, Math.min(DELTA_EVENT_MS, deltaFirst + DELTA_MAX_WAIT_MS - now)),
  );
};

const boot = () => {
  if (!bootInflight) {
    bootInflight = (async () => {
      const probe = await deps.api(`/api/items?since=${VERSION_PROBE}`).catch(() => null);
      const v = typeof probe?.version === "number" ? probe.version : null;
      // a null probe (an older daemon) leaves version unset — every burst
      // then falls back to one debounced full reload, the old behaviour
      await loadFull(v ?? undefined);
    })().finally(() => (bootInflight = null));
  }
  return bootInflight;
};

const ensure = () => {
  if (started || !deps) return;
  started = true;
  deps.onEvent((m) => {
    // the event envelope names its workspace — another workspace's writes
    // cannot move this store's version, so they cost no fetch
    const ws = deps.workspace?.();
    const d = m?.data ?? {};
    if (ws && d.ws && d.ws !== ws) return;
    // an event at or below the version our rows already cover — typically
    // the echo of a write whose reply we just folded in — needs no fetch
    if (typeof d.version === "number" && version !== null && d.version <= version) return;
    scheduleDelta();
  });
  void boot();
};

// the LC1 delta a human write reply carries — {version, items, removed}.
// mergeDelta scatters the same fields under the ?since= names
// (ws_version / changed / removed_ids / full_delta) for whichever keys the
// route's own reply already used, so read both spellings, fallback first
const deltaOf = (reply) => {
  if (!reply || typeof reply !== "object") return null;
  const isRows = (v) => Array.isArray(v) && v.every((x) => x && typeof x === "object" && typeof x.id === "string");
  const isIds = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
  const version = typeof reply.ws_version === "number" ? reply.ws_version : typeof reply.version === "number" ? reply.version : null;
  const changed = isRows(reply.changed) ? reply.changed : isRows(reply.items) ? reply.items : null;
  const removed = isIds(reply.removed_ids) ? reply.removed_ids : isIds(reply.removed) ? reply.removed : null;
  const full = reply.full_delta === true || reply.full === true;
  if (version === null || changed === null || removed === null) return null;
  return { version, changed, removed, full };
};

const update = (id, patch) => {
  const fn = typeof patch === "function" ? patch : () => patch;
  if (items === null) return () => {};
  const prev = byId.get(id);
  if (prev === undefined) return () => {};
  const merged = { ...prev, ...fn(prev) };
  const idx = items.findIndex((r) => r.id === id);
  if (idx < 0) return () => {};
  const nextItems = items.slice();
  nextItems[idx] = merged;
  setRows(nextItems);
  emit();
  return () => {
    // roll back only while the row still shows our patch — a delta that
    // landed meanwhile is newer server truth and wins
    if (byId.get(id) !== merged) return;
    const at = items.findIndex((r) => r.id === id);
    if (at < 0) return;
    const back = items.slice();
    back[at] = prev;
    setRows(back);
    emit();
  };
};

const applyWrite = (reply) => {
  const d = deltaOf(reply);
  if (!d) return false;
  ensure();
  if (d.full) {
    if (typeof d.version === "number") version = d.version;
    void loadFull(version ?? undefined);
    return true;
  }
  if (items === null) {
    void boot();
    return true;
  }
  // advance the covered version only across a gap-free step: the reply's
  // delta reaches back to the write's `before`, which equals our version
  // exactly when the reply lands one version ahead — a bigger jump means
  // changes we have not seen sit in between, and the event delta fills them
  if (version !== null && d.version === version + 1) version = d.version;
  if (applyDeltaRows(d.changed, d.removed)) emit();
  return true;
};

export const itemStore = {
  get items() {
    return items;
  },
  get err() {
    return err;
  },
  get version() {
    return version;
  },
  get: (id) => byId.get(id),
  subscribe(fn) {
    ensure();
    subs.add(fn);
    return () => subs.delete(fn);
  },
  reload: () => loadFull(),
  update,
  applyWrite,
  /* One kernel item action — POST /api/items/<id>/<name> and fold the
   * LC1 delta reply into the store, the write path screens share
   * (TE-0622 / PG5: a pack screen's 'file under plan…' goes through this,
   * never a raw /api/items call of its own). */
  action: async (id, name, body) => {
    const reply = await deps.api(`/api/items/${encodeURIComponent(id)}/${name}`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    });
    applyWrite(reply);
    return reply;
  },
};

const pick = (all, kind) => {
  if (all === null) return null;
  if (kind === "all") return all;
  if (kind === "archived") return all.filter((i) => i.archived);
  return all.filter((i) => !i.archived); // the /api/items default
};

/** The shared item list — non-archived by default, or "all" / "archived". */
export function useItems(kind) {
  const [, setV] = useState(0);
  useEffect(() => itemStore.subscribe(() => setV((v) => v + 1)), []);
  return useMemo(
    () => ({ data: pick(itemStore.items, kind), err: itemStore.err, reload: itemStore.reload }),
    [itemStore.items, itemStore.err, kind],
  );
}

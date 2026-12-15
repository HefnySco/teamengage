// Pure selection bookkeeping for the Memory page (TE-0810). A /api/memory
// refetch must not wipe the human's checks: keep the ones whose proposal
// row is still pending, drop only the checks whose proposal settled (left
// the pending list). Returns the same object when nothing changed so the
// state update is a no-op.

export function liveSelection(sel, pending) {
  const current = sel ?? {};
  const alive = new Set((pending ?? []).map((x) => String(x.n)));
  const kept = Object.fromEntries(Object.entries(current).filter(([n]) => alive.has(n)));
  return Object.keys(kept).length === Object.keys(current).length ? current : kept;
}

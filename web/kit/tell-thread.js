// TE-0675 — the team page's Tell boxes show the daemon's per-session tell
// thread. A send pins its record locally as `queued` so the row appears at
// once; the next /api/sessions snapshot carries the same id and wins, so a
// delivered or acked state from the daemon replaces the optimistic copy.
export const mergeTellThread = (messages, extra) => {
  const base = messages ?? [];
  const seen = new Set(base.map((m) => m?.id));
  const pending = (extra ?? []).filter((m) => m?.id && !seen.has(m.id));
  return [...base, ...pending];
};

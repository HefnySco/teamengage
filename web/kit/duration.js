// duration strings like the workspace config's ("24h", "30m", "7d") — same units as parseDuration
export const STALE_MS = 24 * 3600 * 1000;
export const parseDurMs = (s) => {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec((s ?? "").trim());
  return m ? Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]] : undefined;
};

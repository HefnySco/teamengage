export function formatNumber(value) {
  if (!Number.isFinite(value)) throw new Error("cannot format a non-finite number");
  return String(value);
}

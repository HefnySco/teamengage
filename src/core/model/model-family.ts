const MODEL_FAMILIES = new Set(["swe", "sonnet", "opus", "haiku", "gemini"]);

/**
 * The model line a declared id belongs to. Known lines ignore the vendor
 * prefix, version, effort and speed parts; `.` and `-` separate the same
 * way. An unknown id keeps its full normalized name, so only the same name
 * clashes.
 */
export function modelFamily(model: string): string {
  const normalized = model
    .trim()
    .toLowerCase()
    .replace(/[._\-\s]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const family = normalized
    .split("-")
    .filter(Boolean)
    .find((token) => MODEL_FAMILIES.has(token));
  return family ?? normalized;
}

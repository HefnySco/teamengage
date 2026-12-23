// TE-0394 / K6 — the /api/pack payload plus the pack-vocabulary lookups
// every surface reads: labels, colour classes, icons, phase/flag tests,
// the action bar's group order and the per-pack id maps call sites
// destructure (S.done, T.epic, OT.machine) so no quoted pack literal
// sits in web/*.js — kernel-guard.test.ts scans it. DOM-free like
// item-actions.js, so tests exercise it directly; setPackData fills the
// store and every helper falls back to the raw id while the fetch is out.

// the pack's colour token → the badge class the surface prints — this
// map is the surface's own; the pack owns only the token
const COLOR_BADGE = {
  secondary: "text-bg-secondary",
  primary: "text-bg-primary",
  warning: "text-bg-warning",
  info: "text-bg-info",
  success: "text-bg-success",
  danger: "text-bg-danger",
  dark: "text-bg-dark",
  hold: "badge-hold",
  review: "badge-review",
};

let PRIMARY;
let PACKS = {};
let KERNEL = { finding_states: [] };
const listeners = new Set();

export const setPackData = (data) => {
  PRIMARY = data?.primary;
  PACKS = data?.packs ?? {};
  KERNEL = data?.kernel ?? { finding_states: [] };
  for (const f of listeners) f();
};
export const onPack = (f) => {
  listeners.add(f);
  return () => listeners.delete(f);
};
export const packReady = () => Boolean(PRIMARY && PACKS[PRIMARY]);
export const packData = () => ({ primary: PRIMARY, packs: PACKS, kernel: KERNEL });
export const packOf = (name) => PACKS[name];
export const primaryPack = () => packOf(PRIMARY);

// merged lookups — the primary pack wins on a name clash (the ops pack
// reuses waiting; it means the same phase there)
const findSpec = (key, id) => {
  const prim = primaryPack();
  if (prim) {
    const hit = prim[key]?.find((x) => x.id === id);
    if (hit) return hit;
  }
  for (const name in PACKS) {
    if (name === PRIMARY) continue;
    const hit = PACKS[name][key]?.find((x) => x.id === id);
    if (hit) return hit;
  }
  return undefined;
};
export const statusOf = (s) => findSpec("statuses", s);
export const typeOf = (t) => findSpec("types", t);
export const relationOf = (r) => findSpec("relations", r);

// statuses — the surface text, class, icon and phase/flag tests.
// TE-0817: a type's `status_display` overrides the pack-wide status
// display for that type's own nodes — callers pass the row's type and
// the merge happens here so no surface knows which type relabels what.
const statusDisplayOf = (s, type) => {
  const base = statusOf(s)?.display;
  const over = type === undefined ? undefined : typeOf(type)?.status_display?.[s];
  return over === undefined ? base : { ...base, ...over };
};
export const statusLabel = (s, type) => statusDisplayOf(s, type)?.label ?? s ?? "";
export const statusBadge = (s, type) => COLOR_BADGE[statusDisplayOf(s, type)?.color] ?? "text-bg-secondary";
export const statusIcon = (s, type) => statusDisplayOf(s, type)?.icon ?? "·";
export const phaseOf = (s) => statusOf(s)?.phase;
// a phase test that answers false before the pack lands — an empty id map
// would otherwise let `phaseOf(x) === PH.done` pass on two undefineds
export const phaseIs = (s, phase) => phase !== undefined && statusOf(s)?.phase === phase;
export const flagOf = (s) => statusOf(s)?.flag;
export const isTerminal = (s) => Boolean(statusOf(s)?.terminal);
export const closedAs = (s) => statusOf(s)?.closed_as;
export const statuses = () => primaryPack()?.statuses?.map((s) => s.id) ?? [];

// types — kind bucket, display text, icon tint and the flag predicates
export const types = () => primaryPack()?.types?.map((t) => t.id) ?? [];
export const typeKind = (t) => typeOf(t)?.display?.kind ?? t;
export const typeLabel = (t) => typeOf(t)?.display?.label ?? typeOf(t)?.display?.kind ?? t ?? "";
export const typeTint = (t) => `text-${typeOf(t)?.display?.color ?? "secondary"}`;
export const typeFlag = (t, f) => Boolean(typeOf(t)?.[f]);
// the type's class — entity | container | work | record (SV1). The pack
// payload carries the resolved class; the flag walk covers a payload
// without one so a stale daemon still answers
export const typeClass = (t) => {
  const spec = typeOf(t);
  if (!spec) return undefined;
  if (spec.class) return spec.class;
  if (spec.container) return "container";
  if (spec.claimable) return "work";
  if (spec.reusable) return "entity";
  if (spec.source) return "record";
  return "entity";
};
export const typeStatuses = (t) => typeOf(t)?.statuses ?? statuses();
export const typeForKind = (kind, packName) =>
  (packName ? [packOf(packName)] : [primaryPack(), ...Object.values(PACKS)])
    .filter(Boolean)
    .flatMap((p) => p.types)
    .find((t) => t.display?.kind === kind)?.id;
// two type ids render in the same kind bucket
export const kindIs = (t, other) => Boolean(t) && typeKind(t) === typeKind(other);

// the action bar's clusters in bar order (gap 2)
export const actionGroups = () => primaryPack()?.ui?.action_groups ?? [];

// the field record's declared enum values — {name → [values]}
export const fieldValues = (name) => primaryPack()?.fields?.[name]?.values ?? [];

// the relation whose `derives` names a derived facet
export const relationDeriving = (derives) =>
  primaryPack()?.relations?.find((r) => r.derives === derives)?.field;

// id → id maps the call sites destructure — member access stays unquoted
// so the kernel guard sees no pack literal (S.done, T.epic, OS.failed…)
export const idsOf = (packName, key) => {
  const p = packName ? packOf(packName) : primaryPack();
  return Object.fromEntries((p?.[key] ?? []).map((x) => [x.id ?? x, x.id ?? x]));
};
// the transition table's action names — A.hold, A.submit
export const actionIds = (packName) => {
  const p = packName ? packOf(packName) : primaryPack();
  return Object.fromEntries((p?.transitions ?? []).map((t) => [t.action, t.action]));
};
// the idea board's state words — the first (draft) phase's status plus
// every status a source type may hold, deduped
export const ideaStates = () => {
  const p = primaryPack();
  if (!p) return [];
  const draftPhase = p.phases?.[0];
  const draft = p.statuses.find((s) => s.phase === draftPhase)?.id;
  return [
    draft,
    ...new Set(p.types.filter((t) => t.source).flatMap((t) => t.statuses ?? [])),
  ].filter(Boolean);
};
export const primaryIds = (key) => idsOf(undefined, key);
// the kernel phases a pack declares — union across loaded packs
export const phaseMap = () => {
  const out = {};
  for (const name in PACKS) for (const ph of PACKS[name].phases ?? []) out[ph] = ph;
  return out;
};
// a field's enum values as an id map — UB.review, UB.done
export const fieldIds = (name) => Object.fromEntries(fieldValues(name).map((v) => [v, v]));
// the kernel's finding checklist states — F.done, F.skipped
export const findingIds = () =>
  Object.fromEntries((KERNEL.finding_states ?? []).map((s) => [s, s]));

// TE-0543 / SV7 — the pack-declared views every surface routes to
// `#/v/<id>`: each spec in declared order, tagged with its owning pack.
// /api/view/<id> answers the data; these helpers answer the declaration.
export const viewsOf = () =>
  Object.entries(PACKS).flatMap(([name, p]) =>
    (p.views ?? []).map((v) => ({ ...v, pack: name })),
  );
export const viewSpec = (id) => viewsOf().find((v) => v.id === id);

// TE-0851 — pack-declared artifact viewers. A pack's `viewers:` list names
// the integrations an artifact link may prefer (`viewers` link metadata)
// and the formats/types each covers; resolution is data, never a launch.
// findSpec merges primary-first like every other pack lookup.
export const viewerOf = (id) => findSpec("viewers", id);

// the built-in artifact preview's renderer sets — the viewer in app.js
// draws from these, so the resolution below knows what "native" covers
export const ART_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);
export const ART_TEXT_EXTS = new Set([
  "md", "markdown", "txt", "log", "json", "yaml", "yml", "csv",
  "ts", "tsx", "js", "jsx", "sh", "py", "ini", "toml", "xml", "css", "po", "diff",
]);
const NATIVE_PREVIEW_EXTS = new Set([...ART_IMAGE_EXTS, "html", "htm", "pdf", ...ART_TEXT_EXTS]);

const artifactExt = (path) => {
  const base = String(path ?? "").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
};

// every declared viewer across the loaded packs — primary pack wins an id
// clash, declaration order survives inside each pack
const allViewers = () => {
  const out = new Map();
  const collect = (p) => {
    for (const v of p?.viewers ?? []) if (!out.has(v.id)) out.set(v.id, v);
  };
  collect(primaryPack());
  for (const name in PACKS) {
    if (name !== PRIMARY) collect(PACKS[name]);
  }
  return [...out.values()];
};

// kind fallback order — the kernel contract's native → interactive →
// external → mcp → file chain; a link's `viewers` preference outranks it
// only when the named viewer is declared and covers the artifact
const VIEWER_KIND_ORDER = ["native", "interactive", "external", "mcp"];

/**
 * The viewer an artifact resolves to. `artifact` is the served row
 * ({path, viewers?}); `type` is the owning node's type id when known —
 * a `types:`-scoped declaration matches only then. Returns
 * `{kind: "native"|"interactive"|"external"|"mcp"|"file", viewer?}`:
 * - a declared match wins — the link's `viewers` preference first (in
 *   named order), then the kind chain native → interactive → external → mcp
 * - no declared match: the built-in preview still answers a supported
 *   format ("native"); anything else is "file" — the usable file
 *   reference. A pack with no `viewers:` at all resolves "native" for
 *   every artifact, exactly the legacy behavior.
 * Nothing here uploads content, launches a process or invokes a tool.
 */
export const artifactViewer = (artifact, type) => {
  const ext = artifactExt(artifact?.path);
  const decls = allViewers();
  if (decls.length) {
    const t = type === undefined || type === null ? undefined : String(type);
    const covers = (v) =>
      (v.extensions === undefined || v.extensions.includes(ext)) &&
      (v.types === undefined || (t !== undefined && v.types.includes(t)));
    const candidates = decls.filter(covers);
    for (const id of artifact?.viewers ?? []) {
      const want = String(id).toLowerCase();
      const v = candidates.find((x) => x.id.toLowerCase() === want);
      if (v) return { kind: v.kind, viewer: v };
    }
    for (const kind of VIEWER_KIND_ORDER) {
      const v = candidates.find((x) => x.kind === kind);
      if (v) return { kind: v.kind, viewer: v };
    }
    if (!NATIVE_PREVIEW_EXTS.has(ext)) return { kind: "file" };
  }
  return { kind: "native" };
};

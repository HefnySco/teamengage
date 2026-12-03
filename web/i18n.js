// TE-0506 — the web UI's language state and the small helpers every page
// uses. The active language reads from the URL, then localStorage, exactly
// like the workspace picker; Arabic turns the document RTL. This module is
// import-safe in node tests: the DOM parts inertly no-op outside a browser.

const LANGS = ["en", "ar"];
const hasBrowser = typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";
const uiPort = hasBrowser ? location.port || (location.protocol === "https:" ? "443" : "80") : "80";
const langStoreKey = `te.lang.${uiPort}`;

const hashParams = () => {
  if (!hasBrowser) return new URLSearchParams();
  const raw = location.hash.replace(/^#\/?/, "");
  const at = raw.indexOf("?");
  return new URLSearchParams(at < 0 ? "" : raw.slice(at + 1));
};
const searchParams = () => new URLSearchParams(hasBrowser ? location.search : "");
// case is input noise, never a refusal — AR and ar mean the same language
const normalLang = (value) => (String(value ?? "").toLowerCase() === "ar" ? "ar" : "en");
const storedLang = () => {
  if (!hasBrowser) return "";
  try {
    return localStorage.getItem(langStoreKey) ?? "";
  } catch {
    return "";
  }
};

let activeLang = normalLang(searchParams().get("lang") ?? hashParams().get("lang") ?? storedLang() ?? "en");
const listeners = new Set();

const applyDocumentLang = () => {
  if (!hasBrowser) return;
  document.documentElement.lang = activeLang;
  document.documentElement.dir = activeLang === "ar" ? "rtl" : "ltr";
};

const writeLangUrl = () => {
  if (!hasBrowser) return;
  const params = searchParams();
  params.set("lang", activeLang);
  let hash = location.hash;
  const raw = hash.replace(/^#\/?/, "");
  const at = raw.indexOf("?");
  if (at >= 0) {
    const hp = new URLSearchParams(raw.slice(at + 1));
    if (hp.has("lang")) {
      hp.delete("lang");
      const rest = hp.toString();
      hash = "#/" + raw.slice(0, at) + (rest ? `?${rest}` : "");
    }
  }
  const q = params.toString();
  history.replaceState(null, "", location.pathname + (q ? `?${q}` : "") + hash);
};

export const lang = () => activeLang;
export const isRtl = () => activeLang === "ar";
export const onLang = (f) => {
  listeners.add(f);
  return () => listeners.delete(f);
};

const persistLang = () => {
  if (!hasBrowser) return;
  try {
    localStorage.setItem(langStoreKey, activeLang);
  } catch {
    /* storage blocked — the URL still carries the choice */
  }
};

export const setLang = (next) => {
  const lang = normalLang(next);
  const changed = lang !== activeLang;
  activeLang = lang;
  persistLang();
  writeLangUrl();
  applyDocumentLang();
  if (changed) for (const f of listeners) f(activeLang);
};

/** Pick one string out of a plain-or-localized pack display value. */
export const pickLang = (value, lang = activeLang) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const localized = value;
    return localized[normalLang(lang)] ?? localized.en ?? localized.ar ?? "";
  }
  return String(value);
};

/** One-line translation helper: t("inbox", "الوارد") or t({en, ar}). */
export const t = (en, ar) => pickLang(typeof en === "object" && en !== null ? en : { en, ar });

const localizeLabel = (spec, lang) =>
  spec?.label === undefined ? spec : { ...spec, label: pickLang(spec.label, lang) };
const localizeFields = (fields, lang) =>
  Object.fromEntries(
    Object.entries(fields ?? {}).map(([name, spec]) => [name, localizeLabel(spec, lang)]),
  );
const localizeTransitionUi = (ui, lang) => {
  const one = (hint) => localizeLabel(hint, lang);
  return Array.isArray(ui) ? ui.map(one) : one(ui);
};

/**
 * The pack API serves both languages; the pack store keeps the active one so
 * its existing statusLabel/typeLabel callers render localized text with no
 * pack.js change. Plain strings pass through unchanged.
 */
export const localizePackData = (data, lang = activeLang) => {
  if (!data?.packs) return data;
  const packs = Object.fromEntries(
    Object.entries(data.packs).map(([name, pack]) => [
      name,
      {
        ...pack,
        meta: pack.meta?.title === undefined ? pack.meta : { ...pack.meta, title: pickLang(pack.meta.title, lang) },
        statuses: (pack.statuses ?? []).map((s) => ({ ...s, display: localizeLabel(s.display, lang) })),
        types: (pack.types ?? []).map((type) => ({ ...type, display: localizeLabel(type.display, lang) })),
        fields: localizeFields(pack.fields, lang),
        node_fields: pack.node_fields === undefined ? undefined : localizeFields(pack.node_fields, lang),
        transitions: (pack.transitions ?? []).map((transition) => ({
          ...transition,
          ui: transition.ui === undefined ? undefined : localizeTransitionUi(transition.ui, lang),
        })),
      },
    ]),
  );
  return { ...data, packs };
};

/** Draw the common E / ع control beside the workspace picker and theme toggle. */
export const installLanguageControl = () => {
  if (!hasBrowser) return;
  const theme = document.getElementById("theme-toggle");
  const bar = theme?.parentElement;
  if (!theme || !bar || document.getElementById("te-lang-picker")) return;
  const host = document.createElement("div");
  host.id = "te-lang-picker";
  host.className = "btn-group btn-group-sm align-self-center ms-auto";
  host.setAttribute("role", "group");
  host.setAttribute("aria-label", "language");
  for (const code of LANGS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-outline-secondary px-2";
    button.dataset.lang = code;
    button.textContent = code === "ar" ? "ع" : "E";
    button.title = code === "ar" ? "العربية" : "English";
    button.setAttribute("aria-label", button.title);
    button.onclick = () => setLang(code);
    host.appendChild(button);
  }
  const update = () => {
    for (const b of host.querySelectorAll("button")) {
      const on = b.dataset.lang === activeLang;
      b.classList.toggle("btn-secondary", on);
      b.classList.toggle("btn-outline-secondary", !on);
      b.setAttribute("aria-pressed", String(on));
    }
  };
  update();
  onLang(update);
  theme.classList.remove("ms-auto");
  bar.insertBefore(host, theme);
};

persistLang();
applyDocumentLang();
installLanguageControl();

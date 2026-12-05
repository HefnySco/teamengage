// The network surface every screen shares, moved out of app.js: the
// workspace query param, api/post, nav and the 401 banner. The workspace
// bootstrap (token strip, picker, /api/workspaces load) stays in app.js —
// it calls setWorkspace/getWorkspace and resolveWorkspaceReady here.
// Import-safe in node tests: every DOM touch sits behind hasBrowser or
// inside a function a test never calls (the i18n.js convention).
import { t } from "../i18n.js";

const hasBrowser = typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";

export const uiPort = hasBrowser ? location.port || (location.protocol === "https:" ? "443" : "80") : "";
// cookie scope ignores the port, so the live and test daemons need distinct
// cookie names even though both are on 127.0.0.1
export const wsStoreKey = `te.ws.${uiPort}`;

export const hashParams = () => {
  if (!hasBrowser) return new URLSearchParams();
  const raw = location.hash.replace(/^#\/?/, "");
  const at = raw.indexOf("?");
  return new URLSearchParams(at < 0 ? "" : raw.slice(at + 1));
};
export const searchParams = () => new URLSearchParams(hasBrowser ? location.search : "");

let activeWorkspace = hasBrowser
  ? (searchParams().get("ws") ?? hashParams().get("ws") ?? (() => { try { return localStorage.getItem(wsStoreKey); } catch { return null; } })() ?? "")
  : "";
export const getWorkspace = () => activeWorkspace;
export const setWorkspace = (name) => {
  activeWorkspace = name;
};

let resolveReady;
export const workspaceReady = new Promise((resolve) => {
  resolveReady = resolve;
});
export const resolveWorkspaceReady = () => resolveReady?.();

// a stale te_token_<port> cookie (e.g. an older daemon's token) 401s every
// call — say so instead of pages sitting on "loading…" forever
export const authBanner = () => {
  if (!hasBrowser || document.getElementById("te-auth-banner")) return;
  const d = document.createElement("div");
  d.id = "te-auth-banner";
  d.className = "alert alert-danger py-2 small";
  d.textContent = t("session expired — the daemon has a different token; reopen the UI with `te ui`");
  document.getElementById("te-app")?.prepend(d);
};

export const withWorkspace = (path) => {
  const ws = getWorkspace();
  if (!ws) return path;
  const at = path.indexOf("?");
  const base = at < 0 ? path : path.slice(0, at);
  const params = new URLSearchParams(at < 0 ? "" : path.slice(at + 1));
  if (!params.has("ws")) params.set("ws", ws);
  const q = params.toString();
  return base + (q ? `?${q}` : "");
};
export const api = async (path, init) => {
  await workspaceReady;
  const res = await fetch(withWorkspace(path), {
    ...init,
    // no content-type on a bodyless request — Fastify refuses an empty
    // application/json body with FST_ERR_CTP_EMPTY_JSON_BODY before routing
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
  });
  if (res.status === 401) authBanner();
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
};
export const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body ?? {}) });

export const nav = (route) => (location.hash = "#/" + route);

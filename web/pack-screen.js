// TE-0578 / PS4 — the pack-screen host. A view that declares `screen:` in
// pack.yaml names a JS module inside its pack folder; the daemon serves
// it read-only at /api/view-screen/<id> and this module dynamic-imports
// it. The module's default export renders as a component with
// { data, onOpen, reload, kit } — `kit` is the whole screen kit
// (web/kit/index.js) because a served module cannot import the bundle
// itself. A screen that fails to load, has no default export, or throws
// while rendering falls back to the generic view plus one error line —
// `fallback(error)` builds that pair.
import { Component } from "preact";
import { useEffect, useState } from "preact/hooks";
import { html, withWorkspace } from "./kit/index.js";

/** The daemon URL a view's screen module answers at — the workspace
 *  query rides along like every /api call. */
export const packScreenUrl = (id) =>
  withWorkspace(`/api/view-screen/${encodeURIComponent(id)}`);

const defaultLoad = (id) => import(packScreenUrl(id));

/** Render errors inside a pack screen land here — the boundary swaps in
 *  the caller's fallback (the error line plus the generic screen). */
class ScreenBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  componentDidCatch(error) {
    this.setState({ error });
  }
  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

/**
 * Mount a view's pack screen. `load` fetches the module — tests pass a
 * stub, the default dynamic-imports the daemon route. Until the module
 * lands the host shows a loading line; on any failure `fallback(error)`
 * renders instead.
 */
export const PackScreen = ({ id, data, onOpen, reload, kit, fallback, load = defaultLoad }) => {
  const [mod, setMod] = useState(null); // { Comp } | { error }
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => load(id))
      .then((m) => {
        if (!live) return;
        setMod(
          typeof m?.default === "function"
            ? { Comp: m.default }
            : { error: new Error("screen module has no default export") },
        );
      })
      .catch((e) => {
        if (live) setMod({ error: e });
      });
    return () => {
      live = false;
    };
  }, [id, load]);
  if (mod?.error) return fallback(mod.error);
  if (!mod) return html`<p class="text-secondary p-2">loading…</p>`;
  const Comp = mod.Comp;
  return html`<${ScreenBoundary} fallback=${fallback}><${Comp} data=${data} onOpen=${onOpen} reload=${reload} kit=${kit} /></${ScreenBoundary}>`;
};

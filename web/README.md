# web/ — the web UI

The browser UI the daemon serves at `/` (UI-0001). A dependency-light SPA:
**Preact + htm** (tagged templates, no JSX step), **Bootstrap 5** for styles,
**mermaid** for the graph view, bundled by **esbuild**
(`npm run build:web` → `dist/`).

- `app.js` — the whole app: auth (`?token=`/`#t=` → port-specific
  `te_token_<port>` cookie), board/inbox/graph views, SSE live updates via
  `/events`, calls the JSON API.
- `page-tools.js` — the shared page toolbar: `RefreshBtn`, `SearchBox` and
  the `PageToolbar` that mounts them in one order (refresh, search, the
  page's own controls), plus `matchQuery` for pages with no richer query
  grammar. Kept free of `app.js` imports so vitest can run it.
- `markdown.js` — renders task-file Markdown in the UI (sections, checklists,
  refs, notes).
- `nav-prefs.js` — the workspace-scoped top-bar order/hidden storage keys,
  with migration from the old global keys.
- `teamengage.css` — the app styles on top of Bootstrap: every meaningful
  colour is a `--te-*` token in `:root` (statuses, plan states, item types);
  imported by `app.js`, bundled into `dist/app.css`.
- `index.html`, `favicon.svg`, `logo.svg` — the shell page and assets.
- `dist/` — generated bundle, do not edit (rebuilt by `npm run build:web`).

The top bar is a small first screen: inbox, plans and advice are pinned by
default and every other page sits behind the ⋯ menu. The order and hidden
choices are stored per workspace (`te.nav.order.<workspace>` and
`te.nav.hidden.<workspace>`); the old global keys seed each workspace once.
The inbox opens with one line of three linked counts — decisions waiting,
advice groups ready, plans in progress.

The UI is a pure client: it never writes files — every action goes through
the daemon API.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// TE-0450 — every page shows the refresh button as the first toolbar control,
// mounted through PageToolbar (never a bare RefreshBtn), and a click re-fetches
// each API the page reads. jsdom is not a dependency, so these are source
// checks like page-tools.test.ts: the fetch coverage is asserted on two pages
// by matching each useApi reload alias inside the toolbar's refresh prop.
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");
const disc = readFileSync(join(here, "../web/discussions.js"), "utf8");
const listSrc = readFileSync(join(here, "../web/views/list.js"), "utf8");
const tools = readFileSync(join(here, "../web/page-tools.js"), "utf8");

// `const Name = ` … up to the next top-level `const`/`function` — a loose
// slice big enough for contains-checks on a component
const block = (src: string, name: string) => {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`${name} not found`);
  const rest = src.slice(start);
  const end = rest.slice(1).search(/\n(?:const [A-Z][A-Za-z]*|function [a-zA-Z])/);
  return end < 0 ? rest : rest.slice(0, end + 1);
};

// the routes of the routes table → the component (and source) that owns the toolbar
// TE-0544: plans and ideas left the map — a bare route name a pack declares
// as a view renders the generic screen in web/views/
const ROUTES: Array<[string, string, string]> = [
  ["inbox", "Inbox", app],
  ["board", "Board", app],
  ["team", "Team", app],
  ["graph", "Graph", app],
  ["diagrams", "Diagrams", app],
  ["activity", "Activity", app],
  ["metrics", "Metrics", app],
  ["sync", "Sync", app],
  ["domains", "Domains", app],
  ["artifacts", "Artifacts", app],
  ["glossary", "Glossary", app],
  ["advice", "Advice", app],
  ["memory", "Memory", app],
  ["archive", "Archive", app],
];

// TE-0576: SmartSearch renders PageToolbar inside the kit, so a page that
// mounts either one shows refresh first — the regex accepts both names
const TOOLBAR = /<\$\{(?:PageToolbar|SmartSearch)\}/;

describe("page refresh (TE-0450): every page mounts the toolbar refresh", () => {
  it("the routes table still lists the routes the toolbar covers", () => {
    const routes = block(app, "routes");
    for (const [name] of ROUTES) {
      expect(routes, `route ${name}`).toMatch(new RegExp(`\\b${name}:`));
    }
    expect(routes).toMatch(/\bops:/);
    expect(routes).toMatch(/\bdiscussions:/);
  });

  it.each(ROUTES)("#/%s mounts the toolbar in its component", (_route, comp, src) => {
    expect(block(src, comp)).toMatch(TOOLBAR);
  });

  // the same place on each page: the toolbar (refresh first inside it) sits
  // right after the page heading — nothing but whitespace in between
  it.each(ROUTES)("#/%s shows refresh as the first toolbar control", (_route, comp, src) => {
    expect(block(src, comp)).toMatch(/<\/h2>\s*<\$\{(?:PageToolbar|SmartSearch)\}/);
  });

  it("discussions and ops show refresh first too", () => {
    // TE-0544: the discussions list is the pack-declared view — its
    // toolbar is the generic ListView's (SmartSearch since TE-0576)
    expect(block(listSrc, "ListView")).toMatch(/<\/h2>\s*<\$\{(?:PageToolbar|SmartSearch)\}/);
    expect(block(app, "OpsTabs")).toMatch(/<\/h2>\s*<\$\{PageToolbar\}/);
  });

  it("the item page's refresh follows its id in the sticky bar", () => {
    expect(block(app, "ItemView")).toMatch(/<span class="id flex-shrink-0">\$\{it\.meta\.id\}<\/span>\s*<\$\{TierChip\} t=\$\{it\.meta\.tier\} \/>\s*<\$\{PageToolbar\}/);
  });

  it("ops mounts PageToolbar in the tabs bar and the two detail headers", () => {
    for (const comp of ["OpsTabs", "OpsJob", "OpsPlaybook"]) {
      expect(block(app, comp), comp).toContain("<${PageToolbar}");
    }
  });

  it("discussions mounts the toolbar on the list and the discussion view", () => {
    expect(block(listSrc, "ListView")).toMatch(TOOLBAR);
    expect(block(disc, "DiscussionView")).toContain("<${PageToolbar}");
  });

  it("the item page mounts PageToolbar in its sticky bar", () => {
    const item = block(app, "ItemView");
    expect(item).toContain("sticky-top");
    expect(item).toContain("<${PageToolbar}");
  });

  it("no page keeps a bare RefreshBtn outside PageToolbar", () => {
    for (const [name, src] of [
      ["app.js", app],
      ["discussions.js", disc],
    ] as const) {
      expect(src, name).not.toContain("<${RefreshBtn}");
    }
    // the only mounted RefreshBtn lives inside page-tools.js's PageToolbar
    expect(tools).toContain("<${RefreshBtn}");
  });

  // the fetch coverage, checked on two pages: every useApi/useItems reload
  // the component destructures must sit inside its toolbar refresh prop
  const reloadAliases = (b: string) => {
    const names = new Set<string>();
    for (const m of b.matchAll(/const\s*\{[^}]*\}\s*=\s*(?:useApi|useItems)\(/g)) {
      const alias = /reload\s*:\s*(\w+)/.exec(m[0]);
      if (alias) names.add(alias[1]);
      else if (/\breload\b/.test(m[0])) names.add("reload");
    }
    return names;
  };

  it.each([
    ["board", "Board", app],
    ["archive", "Archive", app],
  ])("#/%s refresh starts a new fetch of each API the page reads", (_r, comp, src) => {
    const b = block(src, comp);
    // the toolbar's refresh prop — its expression body carries no `}` so the
    // first `}` ends it
    const expr = /refresh=\$\{([^}]*)\}/.exec(b)?.[1] ?? "";
    const aliases = [...reloadAliases(b)];
    expect(aliases.length, `${comp} reads no useApi/useItems`).toBeGreaterThan(0);
    for (const name of aliases) {
      expect(expr, `${comp} refresh must call ${name}`).toContain(name);
    }
  });

  it("the button spins until every bundled fetch ends", () => {
    // RefreshBtn sets busy, awaits refresh() and only then clears the spin
    const btn = block(tools, "RefreshBtn");
    expect(btn).toContain("await refresh()");
    expect(btn).toContain("setBusy(true)");
    expect(btn).toContain("setBusy(false)");
    // Promise.all is how multi-fetch pages bundle — one await, one spin
    expect(app).toMatch(/refresh=\$\{\(\)\s*=>\s*Promise\.all\(\[/);
  });
});

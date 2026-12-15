import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// TE-0451 — every route page carries the shared SearchBox beside refresh:
// the test reads the routes table of web/app.js and fails when a route
// component does not render PageToolbar with an onQuery handler, so a new
// page cannot ship without the two controls. Source checks like
// page-refresh.test.ts — jsdom is not a dependency.

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");
const listSrc = readFileSync(join(here, "../web/views/list.js"), "utf8");

// `const Name = ` … up to the next top-level `const`/`function` — a loose
// slice big enough for contains-checks on a component
const block = (src: string, name: string) => {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`${name} not found`);
  const rest = src.slice(start);
  const end = rest.slice(1).search(/\n(?:const [A-Z][A-Za-z]*|function [a-zA-Z])/);
  return end < 0 ? rest : rest.slice(0, end + 1);
};

// the routes table, read from source — [route, component] pairs
const ROUTES: Array<[string, string]> = [...block(app, "routes").matchAll(/\b(\w+):\s*([A-Z]\w*)/g)].map((m) => [
  m[1],
  m[2],
]);

// the component that owns the toolbar when the route component delegates —
// every ops sub-view mounts OpsTabs; TE-0544: the discussions route wraps
// the pack-declared list view, whose toolbar lives in views/list.js
const TOOLBAR_OWNER: Record<string, string> = { ops: "OpsTabs", discussions: "ListView" };
const SRC: Record<string, string> = { ListView: listSrc };

const toolbarBlock = (route: string, comp: string) => {
  const owner = TOOLBAR_OWNER[route] ?? comp;
  return block(SRC[owner] ?? app, owner);
};

describe("page search (TE-0451): every page mounts the toolbar search", () => {
  it("the routes table still lists 16 routes", () => {
    expect(ROUTES.length).toBe(16);
  });

  it.each(ROUTES)("#/%s renders the toolbar search", (route, comp) => {
    const b = toolbarBlock(route, comp);
    // TE-0576: SmartSearch mounts PageToolbar inside the kit — either name
    // in the page source means refresh + search + suggestions are wired
    expect(b, `${TOOLBAR_OWNER[route] ?? comp} mounts the search toolbar`).toMatch(/<\$\{(?:PageToolbar|SmartSearch)\}/);
    expect(b, `${TOOLBAR_OWNER[route] ?? comp} hands a query to the toolbar`).toMatch(/onQuery=/);
  });

  // every ops sub-view owns a query and hands it to the shared tabs bar —
  // a new ops page that skips it fails here
  it.each(["OpsMatrix", "OpsList", "OpsPlaybooks", "OpsMachines"])("%s passes its query into OpsTabs", (comp) => {
    expect(block(app, comp)).toMatch(/onQuery=\$\{setQ\}/);
  });

  // the pages wired here use the plain matcher — pages with a richer
  // grammar (inbox, board, advice) keep their own; TE-0544: the generic
  // list view filters through matchQuery too
  it.each([
    "Team",
    "Metrics",
    "Sync",
    "Domains",
    "Diagrams",
    "Activity",
    "OpsMatrix",
    "OpsList",
    "OpsPlaybooks",
    "OpsMachines",
    "OpsEnvDiagram",
    "Memory",
  ])("%s filters its rows through matchQuery", (comp) => {
    expect(block(app, comp)).toContain("matchQuery(");
  });

  // TE-0556: the generic views filter through the richer view matcher —
  // words, @holder, #domain and is:flags — which page-tools matchQuery
  // cannot express
  it("ListView filters through matchViewQuery", () => {
    expect(block(listSrc, "ListView")).toContain("matchViewQuery(");
  });

  // one line names the query when a page shows no row — asserted on every
  // page this task wires
  it.each([
    ["app", app, "Team"],
    ["app", app, "Metrics"],
    ["app", app, "Sync"],
    ["app", app, "Domains"],
    ["app", app, "Diagrams"],
    ["app", app, "Advice"],
    ["app", app, "Activity"],
    ["app", app, "OpsMatrix"],
    ["app", app, "OpsList"],
    ["app", app, "OpsPlaybooks"],
    ["app", app, "OpsEnvDiagram"],
    ["app", app, "Memory"],
  ] as const)("%s says what found nothing, with the query", (_file, src, comp) => {
    expect(block(src, comp), comp).toMatch(/matches “/);
  });

  // the generic screens name the empty state through i18n keys instead
  it("the generic views say when nothing matches", () => {
    expect(block(listSrc, "ListView")).toContain('tk("noRowsMatch")');
    expect(block(listSrc, "ListView")).toContain('tk("viewEmpty")');
  });

  it("advice batches the visible rows only", () => {
    // a group's records shrink to the filter hits before the count and the
    // batch body read them — no query means the whole group stays visible
    const b = block(app, "Advice");
    expect(b).toContain("records: g.records.filter(");
    expect(b).toContain("adviceRecHit");
  });

  it("discussions and activity keep no plain filter input", () => {
    expect(block(listSrc, "ListView")).not.toMatch(/<input[^>]*type="text"/);
    expect(block(app, "Activity")).not.toMatch(/<input[^>]*type="text"/);
  });
});

describe("rich search (TE-0462, TE-0576): the pages mount the kit SmartSearch", () => {
  // TE-0576: inbox, board, graph and advice mount the kit's SmartSearch —
  // the @agent/#domain/is:flag dropdown, the arrow/enter/esc keys and the
  // session memory live in web/kit/search.js, not in per-page copies
  it.each(["Inbox", "Board", "Graph", "Advice", "Archive"])("%s mounts SmartSearch", (comp) => {
    expect(block(app, comp), comp).toContain("<${SmartSearch");
  });

  it("the dropdown key handling lives only in the kit", () => {
    for (const name of ["searchSugKeyDown", "SearchSug", "sugSel", "sugOff", "sugFocus"]) {
      expect(app, `${name} must live in web/kit/search.js only`).not.toContain(name);
    }
  });
});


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
const disc = readFileSync(join(here, "../web/discussions.js"), "utf8");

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
// every ops sub-view mounts OpsTabs, discussions mounts DiscussionsList
const TOOLBAR_OWNER: Record<string, string> = { ops: "OpsTabs", discussions: "DiscussionsList" };
const SRC: Record<string, string> = { Discussions: disc };

const toolbarBlock = (route: string, comp: string) => block(SRC[comp] ?? app, TOOLBAR_OWNER[route] ?? comp);

describe("page search (TE-0451): every page mounts the toolbar search", () => {
  it("the routes table still lists 17 routes", () => {
    expect(ROUTES.length).toBe(17);
  });

  it.each(ROUTES)("#/%s renders PageToolbar with a search handler", (route, comp) => {
    const b = toolbarBlock(route, comp);
    expect(b, `${TOOLBAR_OWNER[route] ?? comp} mounts PageToolbar`).toContain("<${PageToolbar}");
    expect(b, `${TOOLBAR_OWNER[route] ?? comp} hands a query to PageToolbar`).toMatch(/onQuery=/);
  });

  // every ops sub-view owns a query and hands it to the shared tabs bar —
  // a new ops page that skips it fails here
  it.each(["OpsMatrix", "OpsList", "OpsPlaybooks", "OpsMachines"])("%s passes its query into OpsTabs", (comp) => {
    expect(block(app, comp)).toMatch(/onQuery=\$\{setQ\}/);
  });

  // the pages wired here use the plain matcher — pages with a richer
  // grammar (inbox, board, plans, ideas) keep their own
  it.each([
    "Team",
    "Metrics",
    "Sync",
    "Domains",
    "Diagrams",
    "Advice",
    "Activity",
    "OpsMatrix",
    "OpsList",
    "OpsPlaybooks",
    "OpsMachines",
    "OpsEnvDiagram",
  ])("%s filters its rows through matchQuery", (comp) => {
    expect(block(app, comp)).toContain("matchQuery(");
  });

  it("DiscussionsList filters through matchQuery too", () => {
    expect(block(disc, "DiscussionsList")).toContain("matchQuery(");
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
    ["disc", disc, "DiscussionsList"],
  ] as const)("%s says what found nothing, with the query", (_file, src, comp) => {
    expect(block(src, comp), comp).toMatch(/matches “/);
  });

  it("advice batches the visible rows only", () => {
    // a group's records shrink to the filter hits before the count and the
    // batch body read them — no query means the whole group stays visible
    const b = block(app, "Advice");
    expect(b).toContain("records: g.records.filter(");
    expect(b).toContain("adviceRecHit");
  });

  it("discussions and activity keep no plain filter input", () => {
    expect(block(disc, "DiscussionsList")).not.toMatch(/<input[^>]*type="text"/);
    expect(block(app, "Activity")).not.toMatch(/<input[^>]*type="text"/);
  });
});

describe("plans rich search (TE-0462): Plans uses the inbox/board search language", () => {
  it.each(["Inbox", "Board", "Plans"])("%s handles suggestion keys through the shared handler", (comp) => {
    expect(block(app, comp), comp).toContain("searchSugKeyDown(e, sug, sel, applySug, setSugSel");
  });

  it("the Plans placeholder names the rich grammar", () => {
    expect(block(app, "Plans")).toContain('placeholder="search plans and their tasks… · @agent #domain is:flag"');
  });

  it("Plans builds and renders the same suggestion menu", () => {
    const b = block(app, "Plans");
    expect(b).toContain("searchSug(q, data)");
    expect(b).toContain("suggestions=${sug && html`<${SearchSug} sug=${sug} sel=${sel} onPick=${applySug} />`}");
    expect(b).toContain("onFocus=${() => setSugFocus(true)}");
    expect(b).toContain("onBlur=${() => setSugFocus(false)}");
    expect(b).toContain("setSugOff(true); // first Esc closes the dropdown; a second clears the query");
  });

  it("Plans keeps subtree filtering and gives is:stuck the workspace rules", () => {
    const b = block(app, "Plans");
    expect(b).toContain("matches(i, words, mctx) || (kids.get(i.id) ?? []).some(subtreeMatches)");
    expect(b).toContain("maxAttempts: ws?.max_attempts");
    expect(b).toContain("parseDurMs(ws?.stale_after) ?? STALE_MS");
  });

  it("Plans opens the only direct hit on Enter, like Inbox and Board", () => {
    const b = block(app, "Plans");
    expect(b).toContain("data.filter((i) => inView.has(i.id) && matches(i, words, mctx))");
    expect(b).toContain("if (directHits.length === 1) onOpen(directHits[0].id);");
  });
});


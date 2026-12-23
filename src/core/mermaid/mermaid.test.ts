import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Index } from "../index/index.js";
import { renderGraphData, renderMermaid, type MermaidOpts, type ItemKind } from "./mermaid.js";

let dir: string;
let plans: string;

function writeItem(base: string, id: string, fields: Record<string, string> = {}) {
  const prefix = id.split("-")[0];
  mkdirSync(join(base, "items", prefix), { recursive: true });
  const meta = { status: "ready", type: "task", title: `"${id}"`, version: "1", ...fields };
  writeFileSync(
    join(base, "items", prefix, `${id}.md`),
    `---\n${Object.entries({ id, ...meta })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n")}\n---\n`,
  );
}

function item(id: string, fields: Record<string, string> = {}) {
  writeItem(plans, id, fields);
}

let idx: Index;
let largeDir: string;
let largeIdx: Index;

const longTitle = (n: number) =>
  `Long graph node title ${n} with enough characters to pass every compact detail boundary`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "te-mm-"));
  plans = join(dir, ".teamengage");
  item("TE-0001", { type: "epic", status: "draft" });
  item("GL-0001", { parent: "TE-0001", status: "done", tier: "light" });
  item("GL-0002", { depends_on: "[GL-0001]", parent: "TE-0001", title: '\'q "uote" [x] {y}\'', tier: "standard" });
  item("GL-0003", { depends_on: "[GL-0002]", status: "in_progress", tier: "heavy" });
  item("GL-0004", {
    status: "in_review",
    ai_review: '{verdict: "ok", reviewed_by: "bot@m#1", reviewed_at: "2026-01-01T00:00:00Z", needs_human: true}',
  });
  item("GL-0005", {
    status: "in_review",
    ai_review: '{verdict: "issues", reviewed_by: "bot@m#1", reviewed_at: "2026-01-01T00:00:00Z"}',
  });
  // a problem found by GL-0002 — no parent, so it sits outside TE-0001's subtree
  item("GL-0006", { type: "bug", found_by: "[GL-0002]" });
  // one node per remaining kind (TE-0276) — idea, discussion, feature,
  // plus a plain task tagged #bug (the second way an item is a bug)
  item("GL-0007", { type: "idea" });
  item("GL-0008", { type: "discussion" });
  item("GL-0009", { type: "feature" });
  item("GL-0010", { domains: "[bug]" });
  idx = await Index.load(plans);

  largeDir = mkdtempSync(join(tmpdir(), "te-mm-large-"));
  const largePlans = join(largeDir, ".teamengage");
  writeItem(largePlans, "AA-1000", { type: "epic", status: "draft", title: `"${longTitle(0)}"` });
  for (let n = 1; n <= 501; n++) {
    const fields: Record<string, string> = {
      status: n <= 200 ? "done" : "ready",
      title: `"${longTitle(n)}"`,
    };
    if (n <= 2) fields.parent = "AA-1000";
    if (n === 1) fields.tier = "standard";
    if (n === 2) {
      fields.ai_review = '{verdict: "ok", reviewed_by: "bot@m#1", reviewed_at: "2026-01-01T00:00:00Z"}';
    }
    writeItem(largePlans, `GL-${1000 + n}`, fields);
  }
  largeIdx = await Index.load(largePlans);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(largeDir, { recursive: true, force: true });
});

describe("renderMermaid", () => {
  it("is deterministic — same input, byte-identical output", () => {
    expect(renderMermaid(idx)).toBe(renderMermaid(idx));
  });

  it("renders nodes, dep edges solid, parent edges dotted, classDefs", () => {
    const out = renderMermaid(idx);
    expect(out).toContain("flowchart LR");
    expect(out).toContain("GL_0001 --> GL_0002");
    expect(out).toContain("TE_0001 -.-> GL_0002");
    expect(out).toContain("classDef done");
    expect(out).toContain(":::done");
    expect(out).toContain(":::in_progress");
  });

  it("badges plans: stacked-docs shape, n/m parts finished", () => {
    const out = renderMermaid(idx);
    expect(out).toContain('TE_0001@{ shape: docs, label: "📋 TE-0001 TE-0001 · 1/2" }');
    expect(out).toContain("class TE_0001 draft");
    expect(out).toContain('GL_0001["📄 GL-0001 GL-0001"]');
    expect(out).not.toContain("GL_0001@{");
  });

  it("marks every node's kind and fills the kinds out-param (TE-0276)", () => {
    const kinds: Record<string, ItemKind> = {};
    const out = renderMermaid(idx, { kinds });
    // the label opens with the kind's compact marker — same vocabulary as
    // the web ItemKindIcon (app.js itemKind/KIND_ICON)
    expect(out).toContain('TE_0001@{ shape: docs, label: "📋 TE-0001'); // plan
    expect(out).toContain('GL_0001["📄 GL-0001'); // task
    expect(out).toContain('GL_0007["💡 GL-0007'); // idea
    expect(out).toContain('GL_0008["💬 GL-0008'); // discussion
    expect(out).toContain('GL_0009["✨ GL-0009'); // feature
    expect(out).toContain('GL_0006["🐞 GL-0006'); // type bug
    expect(out).toContain('GL_0010["🐞 GL-0010'); // task tagged #bug
    // /api/graph returns this map so the web tooltip can name the kind
    expect(kinds).toMatchObject({
      "TE-0001": "plan",
      "GL-0001": "task",
      "GL-0007": "idea",
      "GL-0008": "discuss",
      "GL-0009": "feature",
      "GL-0006": "bug",
      "GL-0010": "bug",
    });
  });

  it("fills the tiers out-param for tiered nodes only", () => {
    const tiers: Record<string, string> = {};
    renderMermaid(idx, { tiers });
    expect(tiers).toMatchObject({
      "GL-0001": "light",
      "GL-0002": "standard",
      "GL-0003": "heavy",
    });
    expect(tiers["GL-0004"]).toBeUndefined();
    expect(tiers["TE-0001"]).toBeUndefined();
  });

  it("escapes quotes and brackets in labels", () => {
    const out = renderMermaid(idx);
    expect(out).not.toContain('"quotey [brackets]"');
    expect(out).toContain("#quot;");
    expect(out).toContain("#91;");
  });

  it("scopes to roots with depth", () => {
    const out = renderMermaid(idx, { roots: ["GL-0002"], depth: 0 });
    expect(out).toContain("GL_0002");
    expect(out).not.toContain("GL_0001[");
  });

  it("outlines highlighted search hits", () => {
    const out = renderMermaid(idx, { roots: ["GL-0002"], highlight: ["GL-0002"] });
    expect(out).toContain("class GL_0002 searchHit");
    expect(out).toContain("classDef searchHit stroke:#d63384,stroke-width:3px");
    expect(out).not.toContain("class GL_0001 searchHit");
  });

  it("caps nodes and adds '+N more'", () => {
    const out = renderMermaid(idx, { maxNodes: 2 });
    expect(out).toContain('+9 more');
  });

  it("scoped cap keeps BFS order — the root survives, the periphery folds", () => {
    // GL-0003 <- GL-0002 <- {GL-0001, TE-0001, GL-0006(found_here)}: alphabetical
    // order would cut the searched root itself; BFS order drops the furthest instead
    const out = renderMermaid(idx, { roots: ["GL-0003"], maxNodes: 2 });
    expect(out).toContain("GL_0003");
    expect(out).toContain("GL_0002");
    expect(out).toContain("+3 more");
    expect(out).not.toContain("GL_0001[");
    expect(out).not.toContain("TE_0001");
    expect(out).not.toContain("GL_0006");
  });

  it("marks review items: AI ✓/✗, ⚑ needs_human, ⏱ auto-accept armed", () => {
    const out = renderMermaid(idx, {
      autoAcceptAt: (i) => (i.meta.id === "GL-0004" ? "2099-01-01T00:00:00Z" : undefined),
    });
    expect(out).toContain('GL_0004["📄 GL-0004 GL-0004 · AI ✓ ⚑ ⏱"]');
    expect(out).toContain('GL_0005["📄 GL-0005 GL-0005 · AI ✗"]');
    expect(out).not.toContain('GL_0001["📄 GL-0001 GL-0001 ·');
  });

  it("filters by status", () => {
    const out = renderMermaid(idx, { filter: { status: "done" } });
    expect(out).toContain("GL_0001");
    expect(out).not.toContain("GL_0002");
  });

  it("walks found links: a found_by problem joins scoped graphs with a thick edge", () => {
    // GL-0006 is outside TE-0001's subtree but reachable from the plan root
    // through GL-0002's found_here
    const out = renderMermaid(idx, { roots: ["TE-0001"] });
    expect(out).toContain("GL_0006[");
    expect(out).toContain("GL_0002 ==> GL_0006");
    // and the problem itself walks back to its finding item
    expect(renderMermaid(idx, { roots: ["GL-0006"] })).toContain("GL_0002 ==> GL_0006");
  });

  it("plan-scope render shows a found_by problem outside the subtree", () => {
    // mirrors /api/graph?under=: subtree ids plus problems found in them,
    // rendered at depth 0 (DE-0134)
    const scope = ["TE-0001", ...idx.descendants("TE-0001")];
    for (const nid of [...scope]) {
      for (const f of idx.items.get(nid)!.found_here) scope.push(f.id);
    }
    const out = renderMermaid(idx, { roots: scope, depth: 0 });
    expect(out).toContain("GL_0006[");
    expect(out).toContain("GL_0002 ==> GL_0006");
  });

  it("keeps full titles through 200 shown nodes — the shown count decides, not maxNodes", () => {
    const full = longTitle(1);
    const capped = renderMermaid(largeIdx, { maxNodes: 200 });
    expect(capped).toContain(`GL_1001["📄 GL-1001 ${full}"]`);
    // exactly 200 done items pass this filter: maxNodes=350 must not compact them
    const filtered = renderMermaid(largeIdx, { maxNodes: 350, filter: { status: "done" } });
    expect(filtered).toContain(`GL_1001["📄 GL-1001 ${full}"]`);
  });

  it("shortens titles to 60 characters at the 350-node detail level and drops node decorations", () => {
    const cropped = `${longTitle(1).slice(0, 59)}…`;
    expect(cropped).toHaveLength(60);
    const out = renderMermaid(largeIdx, { maxNodes: 350 });
    expect(out).toContain(`GL_1001["📄 GL-1001 ${cropped}"]`);
    expect(out).not.toContain(`GL_1001["📄 GL-1001 ${longTitle(1)}"]`);
    const plan = out.split("\n").find((line) => line.includes("AA_1000@"));
    const review = out.split("\n").find((line) => line.includes("GL_1002["));
    expect(renderMermaid(largeIdx, { maxNodes: 200 })).toContain(" · 2/2");
    expect(renderMermaid(largeIdx, { maxNodes: 200 })).toContain(" · AI ✓");
    expect(plan).toBeDefined();
    expect(plan).not.toContain("2/2");
    expect(review).toBeDefined();
    expect(review).not.toContain("AI ✓");
  });

  it("shortens titles to 28 characters at the 500-node detail level", () => {
    const cropped = `${longTitle(1).slice(0, 27)}…`;
    expect(cropped).toHaveLength(28);
    const out = renderMermaid(largeIdx, { maxNodes: 500 });
    expect(out).toContain(`GL_1001["📄 GL-1001 ${cropped}"]`);
    expect(out).not.toContain(longTitle(1));
  });

  it("uses kind plus id only above 500 shown nodes and keeps edges, colours and tiers", () => {
    const tiers: Record<string, string> = {};
    const out = renderMermaid(largeIdx, { maxNodes: 501, tiers });
    expect(out).toContain('GL_1001["📄 GL-1001"]:::done');
    expect(out).toContain('AA_1000@{ shape: docs, label: "📋 AA-1000" }');
    expect(out).toContain("AA_1000 -.-> GL_1001");
    expect(out).toContain("class AA_1000 draft");
    expect(tiers["GL-1001"]).toBe("standard");
    expect(out).not.toContain("Long graph node title");
    expect(out).not.toContain("AI ✓");
  });

  it("fills the titles out-param with the full title of each shown node", () => {
    const titles: Record<string, string> = {};
    renderMermaid(largeIdx, { maxNodes: 501, titles });
    expect(titles["GL-1001"]).toBe(longTitle(1));
    expect(titles["AA-1000"]).toBe(longTitle(0));
    expect(titles["GL-1501"]).toBeUndefined(); // folded into '+1 more'
  });

  it("renders deterministic structured data with node fields and relation edges", () => {
    const opts: MermaidOpts = {
      autoAcceptAt: (i) => (i.meta.id === "GL-0004" ? "2099-01-01T00:00:00Z" : undefined),
    };
    const data = renderGraphData(idx, opts);
    expect(data).toEqual(renderGraphData(idx, opts));
    expect(data.shown).toBe(11);
    expect(data.hidden).toBe(0);

    const nodes = new Map(data.nodes.map((node) => [node.id, node]));
    expect(nodes.get("TE-0001")).toMatchObject({
      title: "TE-0001",
      kind: "plan",
      status: "draft",
      plan_progress: { done: 1, total: 2 },
    });
    expect(nodes.get("GL-0001")).toMatchObject({
      title: "GL-0001",
      kind: "task",
      status: "done",
      tier: "light",
      parent: "TE-0001",
    });
    expect(nodes.get("GL-0004")?.ai_review).toEqual({ verdict: "ok", needs_human: true });
    expect(nodes.get("GL-0004")?.auto_accept_at).toBe("2099-01-01T00:00:00Z");
    expect(nodes.get("GL-0005")?.ai_review).toEqual({ verdict: "issues", needs_human: false });
    expect(nodes.get("GL-0005")?.auto_accept_at).toBeUndefined();

    expect(data.edges).toEqual(
      expect.arrayContaining([
        { id: "depends_on:GL-0001->GL-0002", source: "GL-0001", target: "GL-0002", relation: "depends_on" },
        { id: "parent:TE-0001->GL-0002", source: "TE-0001", target: "GL-0002", relation: "parent" },
        { id: "found_by:GL-0002->GL-0006", source: "GL-0002", target: "GL-0006", relation: "found_by" },
      ]),
    );
  });

  it("output parses as a real mermaid flowchart (CR-0010)", async () => {
    // node exposes dompurify's factory, not the browser instance mermaid
    // expects — stub the sanitize surface so grammar parsing runs headless
    const { default: dompurify } = await import("dompurify");
    Object.assign(dompurify, {
      sanitize: (t: string) => t,
      addHook: () => {},
      removeHook: () => {},
      removeHooks: () => {},
      removeAllHooks: () => {},
    });
    const { default: mermaid } = await import("mermaid");
    for (const opts of [
      {},
      { roots: ["TE-0001"] },
      { roots: ["TE-0001"], highlight: ["TE-0001"] },
      { filter: { status: "in_progress" } },
      { maxNodes: 2 },
    ] satisfies MermaidOpts[]) {
      const parsed = await mermaid.parse(renderMermaid(idx, opts));
      expect(parsed.diagramType).toBe("flowchart-v2");
    }
    for (const maxNodes of [200, 350, 500, 501]) {
      const parsed = await mermaid.parse(renderMermaid(largeIdx, { maxNodes }));
      expect(parsed.diagramType).toBe("flowchart-v2");
    }
  });
});

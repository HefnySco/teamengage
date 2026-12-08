import { describe, it, expect, beforeEach, vi } from "vitest";
import { h, render } from "preact";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import * as kit from "../web/kit/index.js";

// TE-0663 — the pack layout widgets mounted on the tiny DOM: header chips
// beside the title, the strip band and the foldable sections draw the
// layout GET /api/items/<id> serves; an editable entry opens the FieldCell
// popover and saves one field per POST /fields; a refusal lands as a
// toast; markdown renders through web/markdown.js (never raw HTML).

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

const toasts: string[] = [];
vi.mock("../web/dialogs.js", async (importOriginal) => {
  const mod = (await importOriginal()) as Record<string, unknown>;
  return {
    ...mod,
    toast: (text: unknown) => {
      toasts.push(String(text));
    },
  };
});

const { resolveWorkspaceReady } = kit as unknown as { resolveWorkspaceReady: () => void };
resolveWorkspaceReady();

type Call = { path: string; method: string; body?: unknown };
let calls: Call[] = [];
let postStatus = 200;
let postError = "";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  calls = [];
  toasts.length = 0;
  postStatus = 200;
  postError = "";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ path: String(path), method, body });
      if (method === "POST" && String(path).includes("/fields")) {
        if (postStatus !== 200) return json({ error: postError }, postStatus);
        return json({ ok: true });
      }
      if (String(path).includes("/api/items")) return json({ items: [] });
      return json({});
    }),
  );
});

const tick = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) =>
    c.nodeType === 1 && typeof (c as FakeElement).getAttribute === "function"
      ? [c as FakeElement, ...all(c)]
      : [],
  );
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
const hasClass = (el: FakeElement, cls: string) => byClass(cls)(el);
const texts = (n: FakeNode): string => n.textContent;

// the resolved layout shape ops.layoutOf serves (TE-0662)
const headerEntries = [
  {
    name: "priority", fields: ["priority"], kind: "enum",
    label: { en: "priority", ar: "أولوية" }, values: ["now", "soon", "later"],
    value: "now", widget: "chip", tone: "danger", tone_key: "now", editable: true,
  },
  {
    name: "due", fields: ["due"], kind: "date", label: { en: "due", ar: "استحقاق" },
    value: "2026-12-05", widget: "date", relative: true, editable: true,
  },
];
const stripEntries = [
  {
    name: "start_on + review_by", fields: ["start_on", "review_by"], kind: "date",
    label: { en: "when", ar: "متى" }, value: ["2026-12-01", "2026-12-20"],
    widget: "range", editable: false,
  },
  {
    name: "repeat", fields: ["repeat"], kind: "string", icon: "repeat",
    value: "7d", widget: "text", editable: true,
  },
];
const planSection = {
  id: "plan", label: { en: "Plan", ar: "الخطة" }, open: true, columns: 2,
  fields: [
    { name: "for", fields: ["for"], kind: "string", value: "me", widget: "text", editable: false },
    { name: "role", fields: ["role"], kind: "enum", values: ["support", "ba"], value: "ba", widget: "chip", editable: false },
    {
      name: "context", fields: ["context"], kind: "string", span: 2, editable: true,
      value: "ship **Thursday** <script>alert(1)</script>", widget: "markdown",
    },
  ],
};
const editableFields = [
  { name: "due", kind: "date", optional: true },
  { name: "priority", kind: "enum", values: ["now", "soon", "later"], optional: true },
  { name: "repeat", kind: "string", optional: true },
  { name: "context", kind: "string", optional: true },
];

const { PackHeaderChips, PackStrip, PackSections } = kit as unknown as {
  PackHeaderChips: (p: Record<string, unknown>) => unknown;
  PackStrip: (p: Record<string, unknown>) => unknown;
  PackSections: (p: Record<string, unknown>) => unknown;
};

const mount = (node: unknown) => {
  const host = new FakeElement("div", doc);
  render(h("div", {}, node) as never, host as never);
  return host;
};

describe("pack layout widgets (TE-0663)", () => {
  it("header entries draw as chips with tone classes; the strip is a chain band; sections are details.sec", async () => {
    const host = mount(
      h("div", {},
        h(PackHeaderChips as never, { entries: headerEntries, itemId: "WS-0001", fields: editableFields, onChanged: () => {} }),
        h(PackStrip as never, { entries: stripEntries, st: "ready", itemId: "WS-0001", fields: editableFields, onChanged: () => {} }),
        h(PackSections as never, { sections: [planSection], itemId: "WS-0001", fields: editableFields, onChanged: () => {} }),
      ) as never,
    );
    await tick();
    const header = must(all(host).find(byClass("pk-header")));
    const chips = all(header).filter(byClass("pk-chip"));
    // priority: now chip carries the danger tone; due shows relative text
    expect(chips.map((c) => texts(c))).toEqual(["priority: now", expect.stringContaining("due:")]);
    expect(chips[0].getAttribute("class")).toContain("text-bg-danger");
    expect(texts(host)).toContain("2026-12-01 → 2026-12-20");
    const strip = all(host).find((el) => (el.getAttribute("class") ?? "").includes("pk-strip"));
    expect(strip?.getAttribute("class")).toContain("chain");
    const sec = all(host).find((el) => el.localName === "details" && hasClass(el, "pk-sec"));
    expect(sec?.getAttribute("open")).not.toBeNull();
    expect(texts(sec as FakeElement)).toContain("Plan");
    const grid = all(sec as FakeElement).find((el) => (el.getAttribute("class") ?? "").includes("pk-grid"));
    expect((grid?.style as unknown as { cssText: string }).cssText).toContain("repeat(2");
  });

  it("a type with no layout draws nothing", async () => {
    const host = mount(
      h("div", {},
        h(PackHeaderChips as never, { entries: undefined, itemId: "WS-0002", fields: [], onChanged: () => {} }),
        h(PackStrip as never, { entries: null, st: "ready", itemId: "WS-0002", fields: [], onChanged: () => {} }),
        h(PackSections as never, { sections: [], itemId: "WS-0002", fields: [], onChanged: () => {} }),
      ) as never,
    );
    await tick();
    expect(all(host).filter((el) => (el.getAttribute("class") ?? "").includes("pk-"))).toHaveLength(0);
  });

  it("clicking the editable due chip opens a date input; save posts one field and reloads", async () => {
    let changed = 0;
    const host = mount(
      h(PackHeaderChips as never, { entries: headerEntries, itemId: "WS-0001", fields: editableFields, onChanged: () => { changed++; } }) as never,
    );
    await tick();
    const dueField = all(host).find(
      (el) => hasClass(el, "pk-f") && hasClass(el, "pk-edit") && texts(el).includes("due:"),
    );
    must(dueField).fire("click");
    await tick();
    const pop = all(host).find(byClass("pk-pop"));
    const dateIn = must(all(must(pop)).find((el) => el.localName === "input" && el.getAttribute("type") === "date"));
    dateIn.value = "2026-12-10";
    dateIn.fire("input");
    await tick();
    const saveBtn = must(all(must(pop)).find((el) => el.localName === "button" && texts(el).trim() === "save"));
    saveBtn.fire("click");
    await tick();
    const post = calls.find((c) => c.method === "POST" && c.path.includes("/api/items/WS-0001/fields"));
    expect(post?.body).toEqual({ due: "2026-12-10" });
    expect(changed).toBe(1);
  });

  it("a refused value shows the route's reason in a toast", async () => {
    postStatus = 400;
    postError = "due: not a valid date";
    const host = mount(
      h(PackHeaderChips as never, { entries: headerEntries, itemId: "WS-0001", fields: editableFields, onChanged: () => {} }) as never,
    );
    await tick();
    const dueField = must(
      all(host).find((el) => hasClass(el, "pk-f") && hasClass(el, "pk-edit") && texts(el).includes("due:")),
    );
    dueField.fire("click");
    await tick();
    const pop = must(all(host).find(byClass("pk-pop")));
    const dateIn = must(all(pop).find((el) => el.localName === "input" && el.getAttribute("type") === "date"));
    dateIn.value = "bogus";
    dateIn.fire("input");
    await tick();
    must(all(pop).find((el) => el.localName === "button" && texts(el).trim() === "save")).fire("click");
    await tick();
    expect(toasts.some((t) => t.includes("due: not a valid date"))).toBe(true);
  });

  it("a click inside the open popover bubbles but does not close it", async () => {
    const host = mount(
      h(PackHeaderChips as never, { entries: headerEntries, itemId: "WS-0001", fields: editableFields, onChanged: () => {} }) as never,
    );
    await tick();
    const dueField = must(
      all(host).find((el) => hasClass(el, "pk-f") && hasClass(el, "pk-edit") && texts(el).includes("due:")),
    );
    dueField.fire("click");
    await tick();
    const pop = must(all(host).find(byClass("pk-pop")));
    // real DOM: the click bubbles to the .pk-f toggle — the popover's
    // wrapper must stop it or the editor closes before the user saves
    const dateIn = must(all(pop).find((el) => el.localName === "input" && el.getAttribute("type") === "date"));
    dateIn.fire("click", { bubbles: true });
    await tick();
    expect(all(host).find(byClass("pk-pop"))).toBeDefined();
    const saveBtn = must(all(must(all(host).find(byClass("pk-pop")))).find(
      (el) => el.localName === "button" && texts(el).trim() === "save",
    ));
    saveBtn.fire("click", { bubbles: true });
    await tick();
    const post = calls.find((c) => c.method === "POST" && c.path.includes("/api/items/WS-0001/fields"));
    expect(post).toBeUndefined();
    expect(all(host).find(byClass("pk-pop"))).toBeDefined();
  });

  it("markdown renders through web/markdown.js — a <script> value stays text", async () => {
    const host = mount(
      h(PackSections as never, { sections: [planSection], itemId: "WS-0001", fields: editableFields, onChanged: () => {} }) as never,
    );
    await tick();
    const md = must(all(host).find((el) => hasClass(el, "md-view")));
    const htmlOut = (md as unknown as { innerHTML: string }).innerHTML;
    expect(htmlOut).toContain("&lt;script&gt;");
    expect(htmlOut).toContain("<strong>Thursday</strong>");
    expect(htmlOut).not.toContain("<script>");
  });

  it("TE-0665 shape: block entries and kernel section strings draw nothing", async () => {
    const host = mount(
      h("div", {},
        h(PackHeaderChips as never, {
          entries: [{ block: "dispatch_badge" }, headerEntries[1]],
          itemId: "WS-0001", fields: editableFields, onChanged: () => {},
        }),
        h(PackStrip as never, {
          entries: [{ block: "deps" }], st: "ready", itemId: "WS-0001", fields: [], onChanged: () => {},
        }),
        h(PackSections as never, {
          sections: ["dependencies", "notes", planSection, "history"],
          itemId: "WS-0001", fields: editableFields, onChanged: () => {},
        }),
      ) as never,
    );
    await tick();
    // the header keeps only the field chip — the dispatch_badge block is
    // the page-from-blocks task's job (TE-0666), not a field widget
    const chips = all(host).filter(byClass("pk-chip"));
    expect(chips.map((c) => texts(c)).join(" ")).toContain("due:");
    expect(chips.map((c) => texts(c)).join(" ")).not.toContain("dispatch_badge");
    // an all-block strip draws no empty chain band
    expect(all(host).filter((el) => (el.getAttribute("class") ?? "").includes("pk-strip"))).toHaveLength(0);
    // only the pack field section folds — the kernel section strings
    // (dependencies/notes/history) stay the page's own hardcoded blocks
    const secs = all(host).filter((el) => el.localName === "details" && hasClass(el, "pk-sec"));
    expect(secs).toHaveLength(1);
    expect(texts(secs[0])).toContain("Plan");
    expect(texts(host)).not.toContain("dependencies");
  });

  it("strip and section widgets draw range, tags, check and ref forms", async () => {
    const entries = [
      { name: "t", fields: ["tags"], kind: "array", value: ["a", "b"], widget: "tags", editable: false },
      { name: "c", fields: ["c"], kind: "boolean", value: true, widget: "check", editable: false },
      { name: "r", fields: ["r"], kind: "ref", value: "WS-0002", widget: "ref", editable: false },
    ];
    const host = mount(
      h(PackStrip as never, { entries, st: "ready", itemId: "WS-0001", fields: [], onChanged: () => {} }) as never,
    );
    await tick();
    const badges = all(host).filter((el) => (el.getAttribute("class") ?? "").includes("text-bg-light"));
    expect(badges.map((b) => texts(b))).toEqual(["a", "b"]);
    expect(texts(host)).toContain("✓");
    const ref = all(host).find((el) => el.localName === "a" && el.getAttribute("href") === "#/item/WS-0002");
    expect(ref).toBeDefined();
  });
});

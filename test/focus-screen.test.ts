import { describe, it, expect, beforeEach, vi } from "vitest";
import { h, render } from "preact";
import { setPackData } from "../web/pack.js";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import * as kit from "../web/kit/index.js";
import { FocusView } from "../web/views/focus.js";
import { DialogHost } from "../web/dialogs.js";

// TE-0630 — the focus screen mounted end to end on the tiny DOM: the
// capture box posts one line and clears, Now? reads /api/now with the
// minutes/energy given and shows title + reason, Start posts the focus
// op and swaps to the full-screen focus mode with the three stop
// buttons, and each stop posts its op (waiting collects a name through
// the shared prompt dialog). fetch is stubbed — the kit's api/post and
// itemStore.action all land on it.

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

setPackData({
  primary: "focus",
  packs: {
    focus: {
      name: "focus",
      now: ["age"],
      phases: ["draft", "ready", "in_progress", "done", "closed"],
      statuses: [
        { id: "inbox", phase: "draft" },
        { id: "todo", phase: "ready" },
        { id: "doing", phase: "in_progress" },
        { id: "waiting", phase: "in_progress", flag: "awaiting" },
        { id: "done", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [{ id: "item", claimable: true }],
    },
  },
  kernel: { finding_states: [] },
});

const { api, initItemStore, resolveWorkspaceReady } = kit as unknown as {
  api: (path: string, init?: RequestInit) => Promise<unknown>;
  initItemStore: (d: { api: typeof api }) => void;
  resolveWorkspaceReady: () => void;
};
initItemStore({ api });
resolveWorkspaceReady();

type Call = { path: string; method: string; body?: unknown };
let calls: Call[] = [];
let nowReply: unknown = { id: "TE-9", title: "Write the launch note", reason: "Due today." };

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  calls = [];
  nowReply = { id: "TE-9", title: "Write the launch note", reason: "Due today." };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ path: String(path), method, body });
      if (String(path).includes("/api/focus/capture")) return json({ id: "cap-1", file: "items/cap-1.item.md" });
      if (String(path).includes("/api/focus/remember")) return json({ id: "note-1", item: "TE-9", file: "notes/note-1.note.md" });
      if (String(path).includes("/api/now")) return json(nowReply);
      if (String(path).includes("/api/items/")) return json({ ok: true });
      return json({});
    }),
  );
});

const tick = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
// preact flushes useEffect on a ~100ms afterPaint timer in node — the
// dialog host's emitChange wiring and the modal itself need real time
const settle = () => new Promise((r) => setTimeout(r, 150));

const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
const texts = (n: FakeNode): string => n.textContent;

const brief = async () => ({
  item: {
    meta: { id: "TE-9", title: "Write the launch note", status: "doing" },
    sections: [{ heading: "Summary", body: "Draft the note for **Thursday**." }],
  },
});

const mount = () => {
  const host = new FakeElement("div", doc);
  render(
    h("div", {}, h(FocusView as never, { onOpen: () => {}, brief }), h(DialogHost as never, {})) as never,
    host as never,
  );
  return host;
};

const inputByPlaceholder = (host: FakeElement, ph: string) =>
  all(host).find((el) => el.localName === "input" && el.getAttribute("placeholder") === ph);
const buttonByText = (host: FakeElement, label: string) =>
  all(host).find((el) => el.localName === "button" && texts(el).trim() === label);

describe("focus screen (TE-0630)", () => {
  let host: FakeElement;
  beforeEach(async () => {
    host = mount();
    // DialogHost wires emitChange in a useEffect — let it land before
    // any test opens a prompt
    await settle();
  });

  it("capture box posts one line to /api/focus/capture on Enter and clears itself", async () => {
    const box = must(inputByPlaceholder(host, "capture — one line, Enter"));
    box.value = "buy milk";
    box.fire("input");
    await tick();
    box.fire("keydown", { key: "Enter" });
    await tick();
    const post = calls.find((c) => c.path.includes("/api/focus/capture"));
    expect(post?.method).toBe("POST");
    expect(post?.body).toEqual({ title: "buy milk" });
    expect(must(inputByPlaceholder(host, "capture — one line, Enter")).value).toBe("");
  });

  it("Now? sends minutes and energy, shows the pick with its reason, Start opens focus mode", async () => {
    const minutes = must(inputByPlaceholder(host, "minutes"));
    minutes.value = "25";
    minutes.fire("input");
    const low = all(host).find(
      (el) => el.localName === "input" && el.getAttribute("type") === "checkbox",
    );
    (must(low) as unknown as { checked: boolean }).checked = true;
    must(low).fire("change");
    must(low).fire("input");
    await tick();
    must(buttonByText(host, "Now?")).fire("click");
    await tick();

    const now = calls.find((c) => c.path.includes("/api/now"));
    expect(now?.path).toContain("minutes=25");
    expect(now?.path).toContain("energy=low");
    expect(texts(host)).toContain("Write the launch note");
    expect(texts(host)).toContain("Due today.");

    must(buttonByText(host, "Start")).fire("click");
    await tick();
    const focusPost = calls.find((c) => c.path === "/api/items/TE-9/focus");
    expect(focusPost?.body).toEqual({ op: "start" });

    // focus mode: the overlay holds only the title, the body and the stops
    const overlay = all(host).find(byClass("te-focus-overlay"));
    expect(overlay).toBeDefined();
    const card = texts(must(overlay));
    expect(card).toContain("Write the launch note");
    // the body renders through dangerouslySetInnerHTML — the fake DOM keeps
    // it as a property, not child nodes
    const body = all(must(overlay)).find(byClass("md-view"));
    expect((must(body) as unknown as { innerHTML: string }).innerHTML).toContain("Draft the note for");
    for (const label of ["do" + "ne", "park", "waiting on…"]) {
      expect(buttonByText(must(overlay as FakeElement), label)).toBeDefined();
    }
    // the capture box and Now? row are gone
    expect(inputByPlaceholder(host, "capture — one line, Enter")).toBeUndefined();
  });

  it("done and park post their ops and leave focus mode", async () => {
    nowReply = { id: "TE-9", title: "Write the launch note", reason: "Due today." };
    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    must(buttonByText(host, "Start")).fire("click");
    await tick();
    const overlay = () => all(host).find(byClass("te-focus-overlay"));

    must(buttonByText(must(overlay() as FakeElement), "do" + "ne")).fire("click");
    await tick();
    const donePost = calls.filter((c) => c.path === "/api/items/TE-9/focus").pop();
    expect(donePost?.body).toEqual({ op: "finish" });
    expect(overlay()).toBeUndefined();
    expect(inputByPlaceholder(host, "capture — one line, Enter")).toBeDefined();

    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    must(buttonByText(host, "Start")).fire("click");
    await tick();
    must(buttonByText(must(overlay() as FakeElement), "park")).fire("click");
    await tick();
    const ops = calls.filter((c) => c.path === "/api/items/TE-9/focus").map((c) => c.body);
    expect(ops).toEqual([{ op: "start" }, { op: "finish" }, { op: "start" }, { op: "park" }]);
    expect(overlay()).toBeUndefined();
  });

  it("waiting asks for a name and posts it as for", async () => {
    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    must(buttonByText(host, "Start")).fire("click");
    await tick();
    const overlay = must(all(host).find(byClass("te-focus-overlay")));
    must(buttonByText(overlay, "waiting on…")).fire("click");
    await tick();
    await settle();
    await tick();

    // the shared prompt dialog is open — answer it with a name
    const modal = must(all(host).find(byClass("modal-content")));
    const promptInput = all(modal).find((el) => el.localName === "input");
    must(promptInput).value = "Sara";
    must(buttonByText(modal, "waiting on…")).fire("click");
    await tick();

    const post = calls.filter((c) => c.path === "/api/items/TE-9/focus").pop();
    expect(post?.body).toEqual({ op: "wait", for: "Sara" });
    expect(all(host).find(byClass("te-focus-overlay"))).toBeUndefined();
  });

  it("done asks anything to remember — Save posts a note, Skip makes nothing", async () => {
    const rememberCard = () =>
      all(host).find(
        (el) => el.localName === "div" && (el.getAttribute("class") ?? "").includes("te-focus-remember"),
      );
    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    must(buttonByText(host, "Start")).fire("click");
    await tick();
    must(buttonByText(must(all(host).find(byClass("te-focus-overlay")) as FakeElement), "do" + "ne")).fire("click");
    await tick();

    // the remember card offers the finished item's title, Skip and Save
    const card = must(rememberCard());
    expect(texts(card)).toContain("Anything to remember?");
    expect(texts(card)).toContain("Write the launch note");
    const box = all(card).find((el) => el.localName === "input");
    must(box).value = "the launch moved to Friday";
    must(box).fire("input");
    await tick();
    must(buttonByText(card, "save")).fire("click");
    await tick();
    const post = calls.find((c) => c.path === "/api/focus/remember");
    expect(post?.method).toBe("POST");
    expect(post?.body).toEqual({ item: "TE-9", text: "the launch moved to Friday" });
    expect(rememberCard()).toBeUndefined();

    // a second finish — Skip closes the card and posts nothing
    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    must(buttonByText(host, "Start")).fire("click");
    await tick();
    must(buttonByText(must(all(host).find(byClass("te-focus-overlay")) as FakeElement), "do" + "ne")).fire("click");
    await tick();
    must(buttonByText(must(rememberCard()), "Skip")).fire("click");
    await tick();
    expect(calls.filter((c) => c.path === "/api/focus/remember")).toHaveLength(1);
  });

  it("an empty Now? answer shows the nothing-to-do line", async () => {
    nowReply = {};
    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    expect(texts(host)).toContain("Nothing to do now.");
    expect(buttonByText(host, "Start")).toBeUndefined();
  });

  it("details row sets the capture fields — the post carries them (TE-0648)", async () => {
    // the toggle reveals the field row
    must(buttonByText(host, "details")).fire("click");
    await tick();
    const row = must(all(host).find(byClass("te-focus-fields")));

    const prio = must(row.childNodes.length ? all(row).find((el) => el.localName === "select") : undefined);
    prio.value = "now";
    prio.fire("input");
    const [startIn, dueIn, repeatIn, contextIn] = all(row).filter((el) => el.localName === "input");
    startIn.value = "2026-12-09";
    startIn.fire("input");
    dueIn.value = "2026-12-12";
    dueIn.fire("input");
    repeatIn.value = "1d";
    repeatIn.fire("input");
    contextIn.value = "desk";
    contextIn.fire("input");
    await tick();

    const box = must(inputByPlaceholder(host, "capture — one line, Enter"));
    box.value = "weekly review";
    box.fire("input");
    await tick();
    box.fire("keydown", { key: "Enter" });
    await tick();

    const post = calls.find((c) => c.path.includes("/api/focus/capture"));
    expect(post?.body).toEqual({
      title: "weekly review",
      fields: {
        priority: "now",
        start_on: "2026-12-09",
        due: "2026-12-12",
        repeat: "1d",
        context: "desk",
      },
    });
  });

  it("the pick card shows the item's fields as chips (TE-0648)", async () => {
    nowReply = {
      id: "TE-9",
      title: "Write the launch note",
      reason: "Priority now.",
      meta: { priority: "now", start_on: "2026-12-08T00:00:00Z", due: "2026-12-09", repeat: "1d", context: "desk" },
    };
    must(buttonByText(host, "Now?")).fire("click");
    await tick();
    const card = texts(host);
    expect(card).toContain("priority: now");
    expect(card).toContain("start: 2026-12-08");
    expect(card).toContain("due: 2026-12-09");
    expect(card).toContain("repeat: 1d");
    expect(card).toContain("desk");
  });
});

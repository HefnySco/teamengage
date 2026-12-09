import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mergeTellThread } from "../web/kit/tell-thread.js";

// TE-0675 — the team page Tell boxes show the daemon's tell thread: queued
// at send, delivered/acked as events land, the reply under the message.

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");

const msg = (over: Record<string, unknown>) => ({
  id: "M-01",
  item: "GL-0001",
  text: "hi",
  from: "human",
  priority: "normal",
  state: "queued",
  sent_at: "2026-12-09T10:00:00.000Z",
  ...over,
});

describe("mergeTellThread", () => {
  it("appends extras the snapshot has not caught up with", () => {
    const out = mergeTellThread([msg({ id: "M-01" })], [msg({ id: "M-02" })]);
    expect(out.map((m) => m.id)).toEqual(["M-01", "M-02"]);
  });

  it("the snapshot wins on a shared id — a delivered state replaces queued", () => {
    const out = mergeTellThread(
      [msg({ id: "M-01", state: "delivered", delivered_to: "devin@x#1" })],
      [msg({ id: "M-01", state: "queued" })],
    );
    expect(out).toHaveLength(1);
    expect(out[0].state).toBe("delivered");
  });

  it("handles empty sides", () => {
    expect(mergeTellThread(undefined, [msg({})])).toHaveLength(1);
    expect(mergeTellThread([msg({})], undefined)).toHaveLength(1);
    expect(mergeTellThread(null, null)).toEqual([]);
    expect(mergeTellThread([msg({})], [null, msg({ id: undefined })])).toHaveLength(1);
  });
});

describe("TellBox wiring (TE-0675)", () => {
  it("the session row passes the session thread and live", () => {
    const row = app.slice(app.indexOf("const SessionRow ="), app.indexOf("// TE-0291"));
    expect(row).toContain("live messages=${s.threads?.[iid] ?? []}");
  });

  it("a live send toasts the message id and pins the record as queued", () => {
    const box = app.slice(app.indexOf("const TellBox ="), app.indexOf("// DomainTags lives"));
    expect(box).toContain("mergeTellThread(messages, extra)");
    expect(box).toContain('toast(tf("message {id} sent", { id: m.id }), "success")');
    expect(box).toContain('state: m.state ?? "queued"');
  });

  it("the queued badge carries the next-call tooltip in live mode only", () => {
    const box = app.slice(app.indexOf("const TellBox ="), app.indexOf("// DomainTags lives"));
    expect(box).toContain('tk("tellQueuedTip")');
    expect(box).toContain('m.state === "queued"');
  });

  it("the item page TellBox keeps its plain behaviour — no live prop", () => {
    const itemPage = app.slice(app.indexOf("const tellBoxNode"));
    expect(itemPage).toContain("<${TellBox} id=${id} messages=${b.messages}");
    expect(itemPage.slice(0, itemPage.indexOf("/>") + 2)).not.toContain("live");
  });

  it("the session row tell handler returns the posted message", () => {
    const row = app.slice(app.indexOf("const SessionRow ="), app.indexOf("// TE-0291"));
    expect(row).toContain("return m;");
  });
});

describe("run-log holder chat", () => {
  it("the seat carries no tell control — the chat lives in the run-log dialog", () => {
    const seat = app.slice(app.indexOf("const Seat ="), app.indexOf("// a room's floor log"));
    expect(seat).not.toContain("of-tell");
    expect(seat).not.toContain("TellBox");
    const modal = app.slice(app.indexOf("const RunLogModal ="), app.indexOf("const OpsFloor ="));
    expect(modal).toContain("<${RunLogChat} id=${id} session=${session} onTold=${onTold} height=${chatHeight} rootRef=${chatRef} />");
    expect(modal).toContain('title="fetch the newest tail"');
    expect(modal).toContain("<${RefreshIcon} />");
    expect(modal).toContain('class="of-logactions ms-auto"');
    expect(modal).toContain('role="separator"');
    expect(modal).toContain('aria-label="resize the log and chat"');
    expect(modal).toContain("onPointerDown=${dragSplit}");
    expect(modal).not.toContain("modal-footer");
  });

  it("the chat reads the session thread and pins a send as queued", () => {
    const chat = app.slice(app.indexOf("const RunLogChat ="), app.indexOf("const RunLogModal ="));
    expect(chat).toContain("mergeTellThread(session?.threads?.[id], extra)");
    expect(chat).toContain("post(`/api/items/${id}/tell`");
    expect(chat).toContain('state: m.state ?? "queued"');
    expect(chat).toContain('aria-label="send"');
    expect(chat).toContain("<${SendIcon} />");
    expect(chat).toContain("<${ChatStateMark} state=${m.state} />");
    expect(chat).not.toContain(">send</button>");
    const stateMark = app.slice(app.indexOf("const ChatStateMark ="), app.indexOf("// the run log's holder chat"));
    expect(stateMark).toContain('st === "queued" ? "✓"');
    expect(stateMark).toContain('st === "delivered" || st === "acked" ? "✓✓"');
    expect(stateMark).toContain('st === "queued" ? "sent" : st');
  });

  it("the floor passes the holding session into the run-log dialog", () => {
    const floor = app.slice(app.indexOf("const OpsFloor ="), app.indexOf("// ---- dispatch filter editor"));
    expect(floor).toContain("session=${live.find");
    expect(floor).toContain("(s.holding ?? []).includes(logId)");
    expect(floor).toContain("s.threads?.[logId]");
  });

  it("a seat card opens the dialog even when its run has no log yet", () => {
    const card = app.slice(app.indexOf("const DocCard ="), app.indexOf("// a desk's tray"));
    expect(card).toContain(">${onLog &&");
    expect(card).toContain('title="open the run log and holder chat"');
    expect(card).not.toContain(">${d.has_log &&");
  });
});

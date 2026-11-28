import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailStore } from "./mail.js";

// TE-0285 review: two machines share the plans repo, each appending to its
// own messages/<machine>.jsonl — the read fold must merge by record recency,
// never by which file was read last.
let home: string;
let plans: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-mail-"));
  plans = join(home, ".teamengage");
  mkdirSync(plans, { recursive: true });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("MailStore — per-machine streams folded across machines (TE-0285)", () => {
  it("a state line written on another machine wins the fold even when its file sorts first", async () => {
    // the reviewed break: zz-zeta.jsonl reads last, so the older create line
    // used to overwrite the newer delivered state from aa-alpha.jsonl
    const zeta = new MailStore(plans, "zz-zeta");
    const alpha = new MailStore(plans, "aa-alpha");
    const m = await zeta.send({
      item: "WS-0099",
      text: "check in",
      priority: "normal",
      from: "human",
    });
    await alpha.update(m.id, {
      state: "delivered",
      delivered_via: "reply",
      delivered_at: new Date().toISOString(),
      delivered_to: "sess-1",
    });
    const folded = await zeta.get(m.id);
    expect(folded).toMatchObject({ state: "delivered", delivered_to: "sess-1" });
    // a state line names the machine that wrote it, not the record's creator
    expect(folded!.machine).toBe("aa-alpha");
  });

  it("the same state on two machines — the later timestamp wins the fold", async () => {
    // a redelivery on one machine against a stale delivered line on another
    const zeta = new MailStore(plans, "zz-zeta");
    const alpha = new MailStore(plans, "aa-alpha");
    const m = await zeta.send({
      item: "WS-0099",
      text: "handover",
      priority: "normal",
      from: "human",
    });
    const older = "2026-01-01T00:00:01.000Z";
    const newer = "2026-01-01T00:00:02.000Z";
    await alpha.update(m.id, {
      state: "delivered",
      delivered_via: "reply",
      delivered_at: newer,
      delivered_to: "sess-new",
    });
    await zeta.update(m.id, {
      state: "delivered",
      delivered_via: "hook",
      delivered_at: older,
      delivered_to: "sess-old",
    });
    const folded = await alpha.get(m.id);
    expect(folded).toMatchObject({
      state: "delivered",
      delivered_to: "sess-new",
      delivered_at: newer,
    });
  });

  it("a terminal ack survives a stale delivered line appended from another machine's old view", async () => {
    const alpha = new MailStore(plans, "aa-alpha");
    const zeta = new MailStore(plans, "zz-zeta");
    const m = await alpha.send({
      item: "WS-0099",
      text: "finish",
      priority: "normal",
      from: "human",
    });
    await alpha.update(m.id, {
      state: "delivered",
      delivered_via: "reply",
      delivered_at: new Date().toISOString(),
      delivered_to: "sess-1",
    });
    await alpha.update(m.id, { state: "acked", ack_text: "ok", acked_at: new Date().toISOString() });
    // a machine that has not seen the ack appends a delivered line — the
    // fold must keep the further state
    await zeta.update(m.id, {
      state: "delivered",
      delivered_via: "resume",
      delivered_at: new Date(Date.now() + 1000).toISOString(),
      delivered_to: "sess-2",
    });
    expect((await alpha.get(m.id))!.state).toBe("acked");
  });
});

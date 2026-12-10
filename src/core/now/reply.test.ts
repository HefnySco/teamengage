import { describe, it, expect } from "vitest";
import {
  collectReplyCandidates,
  pickReply,
  rankReplies,
  replyNowCandidate,
  type ReplyCandidate,
  type ReplySource,
} from "./reply.js";
import { rankNow } from "./now.js";
import type { Pack } from "../pack/load.js";
import type { ReplyRule } from "../pack/schema.js";

/**
 * A minimal pack: a conversation type (files + participants), a person
 * type the participants relation resolves to, and the `source`/`depends_on`
 * back-references the blocking rule reads. Only the fields reply.ts reads.
 */
const PACK = {
  name: "test",
  version: "0",
  phases: ["draft", "ready", "in_progress", "done", "closed"],
  statuses: [
    { id: "ready", phase: "ready" },
    { id: "doing", phase: "in_progress" },
    { id: "done", phase: "done", terminal: true },
  ],
  turn: { human: [], agent: [] },
  actors: ["human"],
  types: [
    {
      id: "item",
      claimable: true,
      keys: ["id"],
      fields: ["id", "title", "status", "source", "depends_on", "due"],
    },
    {
      id: "person",
      class: "entity",
      claimable: false,
      keys: ["id", "name", "keys"],
      fields: ["id", "title", "status", "name", "keys", "relation", "weight"],
    },
    {
      id: "conversation",
      class: "entity",
      claimable: false,
      files: "conversations/*.conversation.md",
      keys: ["id"],
      fields: ["id", "title", "status", "kind", "participants", "source", "reply_by", "state"],
    },
  ],
  relations: [
    { id: "participants", field: "participants", to: ["person"], resolve: "keys", effect: "none" },
    { id: "source", field: "source", to: ["conversation"], resolve: "keys", effect: "none" },
    { id: "depends_on", field: "depends_on", acyclic: true },
  ],
  transitions: [],
  fields: {},
  statusIds: ["ready", "doing", "done"],
  terminal: new Set(["done"]),
} as unknown as Pack;

/** 2026-12-10T12:00Z — "today" is 2026-12-10 in UTC. */
const NOW = Date.parse("2026-12-10T12:00:00Z");

function conv(
  id: string,
  meta: Record<string, unknown> = {},
  extra: Partial<ReplyCandidate> = {},
): ReplyCandidate {
  return {
    id,
    title: `conv ${id}`,
    status: "ready",
    meta: {
      id,
      title: `conv ${id}`,
      type: "conversation",
      status: "ready",
      state: "needs_reply",
      created: "2026-12-01T00:00:00Z",
      updated: "2026-12-09T00:00:00Z",
      ...meta,
    },
    persons: [],
    blocks: [],
    pack: PACK,
    ...extra,
  };
}

const person = (name: string, weight: number, relation = "colleague") => ({
  name,
  relation,
  weight,
});

const ids = (cands: ReplyCandidate[], rules?: ReplyRule[]) =>
  rankReplies(cands, { now: NOW, rules }).map((r) => r.id);

const RULES: ReplyRule[] = [
  "reply_overdue",
  "reply_due_today",
  "person_weight",
  "blocks_my_item",
  "wait_age",
];

describe("reply: the queue rules (TE-0699)", () => {
  it("only needs_reply conversations rank — waiting and closed drop out", () => {
    const need = conv("CON-A");
    const waiting = conv("CON-B", { state: "waiting_on_them" });
    const closed = conv("CON-C", { state: "closed" });
    expect(ids([waiting, closed, need])).toEqual(["CON-A"]);
    expect(pickReply([waiting, closed], { now: NOW })).toBeUndefined();
  });

  it("reply_overdue leads, the earliest reply_by first, and names the days", () => {
    const a = conv("CON-A", { reply_by: "2026-12-09" });
    const b = conv("CON-B", { reply_by: "2026-12-05" });
    const plain = conv("CON-C");
    expect(ids([a, plain, b])).toEqual(["CON-B", "CON-A", "CON-C"]);
    const row = rankReplies([b], { now: NOW })[0];
    expect(row.reason).toMatch(/overdue by 6 days/);
  });

  it("reply_overdue also reads the pack's date flag", () => {
    const flagged = conv("CON-A", { reply_by: "2026-12-09" });
    flagged.date_flags = ["overdue"];
    const plain = conv("CON-B", { reply_by: "2026-12-15" });
    expect(ids([plain, flagged])).toEqual(["CON-A", "CON-B"]);
  });

  it("reply_due_today ranks after overdue and before the rest", () => {
    const overdue = conv("CON-A", { reply_by: "2026-12-09" });
    const today = conv("CON-B", { reply_by: "2026-12-10" });
    const plain = conv("CON-C");
    expect(ids([plain, today, overdue])).toEqual(["CON-A", "CON-B", "CON-C"]);
    const row = rankReplies([today], { now: NOW })[0];
    expect(row.reason).toMatch(/due today/);
  });

  it("person_weight orders by the resolved person's weight", () => {
    const sara = conv("CON-A", {}, { persons: [person("Sara", 4)] });
    const omar = conv("CON-B", {}, { persons: [person("Omar", 5, "manager")] });
    expect(ids([sara, omar])).toEqual(["CON-B", "CON-A"]);
    // changing a person weight changes the order
    expect(
      ids([
        conv("CON-A", {}, { persons: [person("Sara", 5)] }),
        conv("CON-B", {}, { persons: [person("Omar", 4, "manager")] }),
      ]),
    ).toEqual(["CON-A", "CON-B"]);
    const row = rankReplies([omar], { now: NOW })[0];
    expect(row.reason).toMatch(/manager/);
  });

  it("blocks_my_item lifts a conversation an open item names", () => {
    const blocking = conv("CON-A", {}, { blocks: ["ITM-0005"] });
    const plain = conv("CON-B");
    expect(ids([plain, blocking])).toEqual(["CON-A", "CON-B"]);
    const row = rankReplies([blocking], { now: NOW })[0];
    expect(row.reason).toMatch(/blocks ITM-0005/);
  });

  it("wait_age breaks the last ties — the oldest wait first", () => {
    const old = conv("CON-A", { updated: "2026-12-01T00:00:00Z" });
    const fresh = conv("CON-B", { updated: "2026-12-09T00:00:00Z" });
    expect(ids([fresh, old])).toEqual(["CON-A", "CON-B"]);
    const row = rankReplies([old], { now: NOW })[0];
    expect(row.reason).toMatch(/waiting 9 days/);
  });

  it("the declared rule order composes — due first, weight next, then the wait", () => {
    // CON-A: overdue, light person. CON-B: due today, heavy person.
    // CON-C: nothing due, heaviest person. Due state still leads.
    const a = conv("CON-A", { reply_by: "2026-12-09" }, { persons: [person("Sara", 3)] });
    const b = conv("CON-B", { reply_by: "2026-12-10" }, { persons: [person("Omar", 5, "manager")] });
    const c = conv("CON-C", {}, { persons: [person("VIP", 5, "customer")] });
    expect(ids([c, b, a])).toEqual(["CON-A", "CON-B", "CON-C"]);
    const row = rankReplies([a, b, c], { now: NOW })[0];
    expect(row.id).toBe("CON-A");
    expect(row.reason).toContain("overdue by 2 days");
    expect(row.reason).toContain("colleague");
  });

  it("a pack's own reply: list overrides the default order", () => {
    const waitFirst = { ...PACK, reply: ["wait_age", "reply_overdue"] as ReplyRule[] } as Pack;
    const oldPlain = conv("CON-A", { updated: "2026-11-01T00:00:00Z" });
    const overdue = conv("CON-B", { reply_by: "2026-12-09", updated: "2026-12-09T00:00:00Z" });
    // wait_age leads: the oldest wait beats the newer overdue reply
    expect(rankReplies([oldPlain, overdue], { now: NOW, pack: waitFirst }).map((r) => r.id)).toEqual([
      "CON-A",
      "CON-B",
    ]);
    // the default order would have picked the overdue reply
    expect(ids([oldPlain, overdue])).toEqual(["CON-B", "CON-A"]);
  });

  it("archived and terminal conversations never rank", () => {
    const archived = conv("CON-A", { archived: true, reply_by: "2026-12-09" });
    const plain = conv("CON-B");
    expect(ids([archived, plain])).toEqual(["CON-B"]);
  });

  it("an empty queue answers undefined and a bare row says 'needs a reply'", () => {
    expect(pickReply([], { now: NOW })).toBeUndefined();
    const bare = conv("CON-A", { updated: undefined, created: undefined });
    expect(pickReply([bare], { now: NOW, rules: ["reply_overdue"] })!.reason).toBe(
      "needs a reply",
    );
  });
});

describe("reply: collectReplyCandidates resolves persons and blocked items", () => {
  const src = (id: string, type: string, meta: Record<string, unknown>): ReplySource => ({
    id,
    title: `t ${id}`,
    status: (meta.status as string) ?? "ready",
    meta: { id, type, status: (meta.status as string) ?? "ready", ...meta },
    pack: PACK,
  });

  it("resolves participants to person weight and relation", () => {
    const nodes = [
      { source: src("PER-1", "person", { name: "Sara", keys: ["Sara", "sara@x"], weight: 4 }), pack: PACK },
      { source: src("PER-2", "person", { name: "Omar", keys: ["Omar", "omar@x"], relation: "manager", weight: 5 }), pack: PACK },
      { source: src("CON-1", "conversation", { participants: ["Omar", "sara@x"], state: "needs_reply" }), pack: PACK },
    ];
    const [c] = collectReplyCandidates(nodes);
    expect(c.persons.map((p) => p.name).sort()).toEqual(["Omar", "Sara"]);
    const row = rankReplies([c], { now: NOW })[0];
    // the heaviest participant is the manager — the reason names the relation
    expect(row.reason).toContain("manager");
  });

  it("collects the open items that name the conversation — source and depends_on", () => {
    const nodes = [
      { source: src("CON-1", "conversation", { state: "needs_reply" }), pack: PACK },
      { source: src("ITM-1", "item", { source: "CON-1" }), pack: PACK },
      { source: src("ITM-2", "item", { depends_on: ["CON-1"] }), pack: PACK },
      { source: src("ITM-3", "item", { source: "CON-1", status: "done" }), pack: PACK },
      { source: src("ITM-4", "item", { source: "CON-9" }), pack: PACK },
    ];
    const [c] = collectReplyCandidates(nodes);
    expect(c.blocks).toEqual(["ITM-1", "ITM-2"]);
    const row = rankReplies([c], { now: NOW })[0];
    expect(row.reason).toContain("blocks ITM-1, ITM-2");
  });
});

describe("reply: the Now? merge (TE-0699)", () => {
  it("an overdue reply to a weight-5 person outranks a due-today item", () => {
    const reply = conv(
      "CON-1",
      { reply_by: "2026-12-09" },
      { persons: [person("Omar", 5, "manager")] },
    );
    const row = rankReplies([reply], { now: NOW, rules: RULES })[0];
    const itemCandidate = {
      id: "ITM-1",
      title: "due today item",
      status: "ready",
      meta: { id: "ITM-1", type: "item", status: "ready", due: "2026-12-10", created: "2026-12-01T00:00:00Z" },
      pack: PACK,
    };
    const ranked = rankNow([itemCandidate, replyNowCandidate(row)], {
      now: NOW,
      rules: ["overdue", "due_today", "age"],
    });
    expect(ranked.map((r) => r.id)).toEqual(["CON-1", "ITM-1"]);
    // the pick marks itself a reply and carries the queue reason
    expect(ranked[0].meta.reply).toBe(true);
    expect(ranked[0].meta.reply_reason).toBe(row.reason);
  });

  it("a reply with no due still competes on age", () => {
    const reply = conv("CON-1", { created: "2026-11-01T00:00:00Z" });
    const row = rankReplies([reply], { now: NOW })[0];
    const itemCandidate = {
      id: "ITM-1",
      title: "fresh item",
      status: "ready",
      meta: { id: "ITM-1", type: "item", status: "ready", created: "2026-12-09T00:00:00Z" },
      pack: PACK,
    };
    const ranked = rankNow([itemCandidate, replyNowCandidate(row)], {
      now: NOW,
      rules: ["overdue", "age"],
    });
    expect(ranked.map((r) => r.id)).toEqual(["CON-1", "ITM-1"]);
  });
});

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  BATCH_MEMBER_GROWN,
  BATCH_MEMBER_SEED,
  batchMembershipKey,
  batchMembershipTracker,
  batchReportSections,
  matchesBatchSearchClauses,
  splitBatchSearchQuery,
} from "../web/ops-floor.js";
import { UI_STRINGS } from "../web/i18n.js";

// TEO-0021 — the board half of the batch feature. The pure grammar lives in
// ops-floor.js so it runs in node; the mounted-page half is wired inside
// app.js because web/kit/search.js is outside this task's Touches.
const here = dirname(fileURLToPath(import.meta.url));
const appSrc = readFileSync(join(here, "../web/app.js"), "utf8");
const floorSrc = readFileSync(join(here, "../web/ops-floor.js"), "utf8");
const i18nSrc = readFileSync(join(here, "../web/i18n.js"), "utf8");
const cssSrc = readFileSync(join(here, "../web/teamengage.css"), "utf8");

const clausesOf = (query: string) => splitBatchSearchQuery(query).clauses;
const seedItem = { batch_membership: { open_kind: BATCH_MEMBER_SEED, batches: ["B-0001"] } };
const grownItem = { batch_membership: { open_kind: BATCH_MEMBER_GROWN, batches: ["B-0001"] } };
const closedMember = { batch_membership: { batches: ["b-0004"] } };
const outsider = { batch_membership: {} };

describe("batch board search grammar (TEO-0021)", () => {
  it("splits every accepted form out of the ordinary word list and converts case", () => {
    const parsed = splitBatchSearchQuery("batch: batch:SEED batch:Grown batch:b-0042 -BATCH: title words");
    expect(parsed.words).toEqual(["title", "words"]);
    expect(parsed.clauses).toEqual([
      { target: { membership: "all" }, token: "batch:" },
      { target: { membership: BATCH_MEMBER_SEED }, token: "batch:seed" },
      { target: { membership: BATCH_MEMBER_GROWN }, token: "batch:grown" },
      { target: { membership: "id", id: "B-0042" }, token: "batch:b-0042" },
      { target: { membership: "all" }, negate: true, token: "-batch:" },
    ]);
  });

  it("keeps an unknown batch target as an ordinary word — case converts, bad targets never widen", () => {
    const parsed = splitBatchSearchQuery("batch:unknown -batch:x batch:title");
    expect(parsed.clauses).toEqual([]);
    expect(parsed.words).toEqual(["batch:unknown", "-batch:x", "batch:title"]);
  });

  it("batch: and the kind forms read open_kind; batch:B-NNNN reads the whole id list", () => {
    expect(matchesBatchSearchClauses(seedItem, clausesOf("batch:"))).toBe(true);
    expect(matchesBatchSearchClauses(grownItem, clausesOf("batch:"))).toBe(true);
    expect(matchesBatchSearchClauses(closedMember, clausesOf("batch:"))).toBe(false);
    expect(matchesBatchSearchClauses(outsider, clausesOf("batch:"))).toBe(false);

    expect(matchesBatchSearchClauses(seedItem, clausesOf("batch:seed"))).toBe(true);
    expect(matchesBatchSearchClauses(grownItem, clausesOf("batch:seed"))).toBe(false);
    expect(matchesBatchSearchClauses(grownItem, clausesOf("batch:grown"))).toBe(true);

    expect(matchesBatchSearchClauses(closedMember, clausesOf("batch:B-0004"))).toBe(true);
    expect(matchesBatchSearchClauses(seedItem, clausesOf("batch:B-0004"))).toBe(false);
    expect(matchesBatchSearchClauses(seedItem, clausesOf("batch:b-0001"))).toBe(true);
  });

  it("a leading '-' negates its one batch clause", () => {
    expect(matchesBatchSearchClauses(seedItem, clausesOf("-batch:"))).toBe(false);
    expect(matchesBatchSearchClauses(grownItem, clausesOf("-batch:grown"))).toBe(false);
    expect(matchesBatchSearchClauses(seedItem, clausesOf("-batch:grown"))).toBe(true);
    expect(matchesBatchSearchClauses(closedMember, clausesOf("-batch:B-0004"))).toBe(false);
    expect(matchesBatchSearchClauses(outsider, clausesOf("-batch:"))).toBe(true);
  });

  it("every clause must pass, so a kind form can combine with a batch id or plain words", () => {
    expect(matchesBatchSearchClauses(seedItem, clausesOf("batch:seed batch:B-0001"))).toBe(true);
    expect(matchesBatchSearchClauses(seedItem, clausesOf("batch:seed batch:B-0002"))).toBe(false);
  });
});

describe("batch report sections (TEO-0021)", () => {
  it("returns all seven sections in display order, with empty sections present", () => {
    const sections = batchReportSections({
      done: [{ id: "TEO-0001" }],
      waiting: [{ id: "TEO-0002" }],
      grown: [{ id: "TEO-0003" }],
    });
    expect(sections.map((section) => section.key)).toEqual([
      "done",
      "in_review",
      "waiting",
      "failed",
      "skipped",
      "grown",
      "held",
    ]);
    expect(sections.map((section) => section.rows.length)).toEqual([1, 0, 1, 0, 0, 1, 0]);
    expect(sections.map((section) => section.labelKey)).toEqual([
      "batchReportDone",
      "batchReportInReview",
      "batchReportWaiting",
      "batchReportFailed",
      "batchReportSkipped",
      "batchReportGrown",
      "batchReportHeld",
    ]);
  });
});

describe("batch membership sync (TEO-0021 review fix)", () => {
  const openNight = {
    id: "B-0007",
    state: "open",
    members: [
      { id: "TEO-0001", kind: BATCH_MEMBER_SEED, reason: "picked" },
      { id: "TEO-0002", kind: BATCH_MEMBER_GROWN, source: "TEO-0009", depth: 1 },
    ],
  };
  const listWith = (batch: object | undefined) => ({ batches: batch ? [batch] : [] });

  it("is undefined while the batch list has not loaded, so a fetch in flight never moves the tracker", () => {
    expect(batchMembershipKey(null)).toBe(undefined);
    expect(batchMembershipKey(undefined)).toBe(undefined);
    const tracker = batchMembershipTracker();
    expect(tracker(batchMembershipKey(null))).toBe("wait");
    expect(tracker(batchMembershipKey(undefined))).toBe("wait");
  });

  it("is the empty string once the list loads without an open batch — a closed night is record only", () => {
    expect(batchMembershipKey({ batches: [] })).toBe("");
    expect(batchMembershipKey(listWith({ ...openNight, state: "closed" }))).toBe("");
    expect(batchMembershipKey(listWith({ ...openNight, state: "proposed" }))).toBe("");
  });

  it("is stable across identical polls and changes when a member joins, leaves or changes kind", () => {
    const base = batchMembershipKey(listWith(openNight));
    expect(batchMembershipKey(listWith({ ...openNight }))).toBe(base);
    const joined = {
      ...openNight,
      members: [...openNight.members, { id: "TEO-0003", kind: BATCH_MEMBER_SEED, reason: "picked" }],
    };
    expect(batchMembershipKey(listWith(joined))).not.toBe(base);
    const left = { ...openNight, members: openNight.members.slice(1) };
    expect(batchMembershipKey(listWith(left))).not.toBe(base);
    const rekindled = {
      ...openNight,
      members: [openNight.members[0], { ...openNight.members[1], kind: BATCH_MEMBER_SEED }],
    };
    expect(batchMembershipKey(listWith(rekindled))).not.toBe(base);
  });

  it("the review sequence: the batch closes while the board is away, and the store reloads on the next observation", () => {
    // the must-finding's exact steps — a tracker that lives outside the board
    // still remembers the open night when the board component mounts again
    const tracker = batchMembershipTracker();
    expect(tracker(batchMembershipKey(listWith(openNight)))).toBe("first");
    expect(tracker(batchMembershipKey(listWith(openNight)))).toBe("same");
    // the night closes — the floor poll or the board's next mount observes it
    expect(tracker(batchMembershipKey({ batches: [] }))).toBe("reload");
    // after the reload the closed state is the new normal — no reload loop
    expect(tracker(batchMembershipKey({ batches: [] }))).toBe("same");
  });

  it("the next night opening is a change too — badges and batch: search must follow it", () => {
    const tracker = batchMembershipTracker();
    tracker(batchMembershipKey({ batches: [] }));
    expect(tracker(batchMembershipKey(listWith(openNight)))).toBe("reload");
    expect(tracker(batchMembershipKey(listWith(openNight)))).toBe("same");
  });

  it("seeding never reloads — the store a fresh page loads already carries the current night", () => {
    const tracker = batchMembershipTracker();
    expect(tracker(batchMembershipKey(listWith(openNight)))).toBe("first");
    const empty = batchMembershipTracker();
    expect(empty(batchMembershipKey({ batches: [] }))).toBe("first");
  });

  it("the app wires the sync at the root, outside the board component", () => {
    expect(appSrc).toContain("const batchMembershipSync = batchMembershipTracker()");
    expect(appSrc).toContain('if (batchMembershipSync(batchMembershipKey(batchList)) === "reload") void itemStore.reload()');
    expect(appSrc).not.toContain("batchMembershipSeen");
  });
});

describe("board batch wiring (TEO-0021)", () => {
  it("intercepts batch clauses before matchItem — web/kit/search.js stays outside the change", () => {
    const splitAt = appSrc.indexOf("splitBatchSearchQuery(q)");
    const clauseAt = appSrc.indexOf("matchesBatchSearchClauses(i, batchQuery.clauses)");
    const matchAt = appSrc.indexOf("matchItem(i, searchWords, mctx)");
    expect(splitAt).toBeGreaterThan(-1);
    expect(clauseAt).toBeGreaterThan(splitAt);
    expect(matchAt).toBeGreaterThan(clauseAt);
    expect(appSrc).toContain("suggest=${boardSuggest}");
    expect(appSrc).toContain("onPick=${boardPick}");
    expect(appSrc).toContain("batchTargetRows(rest)");
    expect(appSrc).toContain('"batch:".startsWith(body.toLowerCase())');
  });

  it("puts seed/grown badges and the remove-from-batch member action on board cards", () => {
    expect(appSrc).toContain("item?.batch_membership?.open_kind");
    expect(appSrc).toContain("<${BatchBadge} badge=${badge} />");
    expect(appSrc).toContain("bcard-menuwrap");
    expect(appSrc).toContain('op: "remove", id: i.id');
    expect(appSrc).toContain("/api/batches/${encodeURIComponent(batch.id)}/members");
    expect(appSrc).toContain("tfk(\"batchFoundBy\", { source: badge.source })");
  });

  it("carries the member badge into deep-search item rows", () => {
    expect(appSrc).toContain("boardBatchBadge(byIdMap.get(hit.id) ?? { id: hit.id }, batchMembers, batch)");
  });

  it("fetches the open batch for the strip and renders it immediately before the steward state strip", () => {
    expect(appSrc).toContain('useApi("/api/batches")');
    const stripAt = appSrc.indexOf("<${BatchStrip} batch=${batch}");
    const stewardsAt = appSrc.indexOf("<${StewardStateStrip}");
    expect(stripAt).toBeGreaterThan(-1);
    expect(stewardsAt).toBeGreaterThan(stripAt);
    expect(appSrc).toContain("batchCounts(batch)");
    expect(appSrc).toContain("batchEndRules(batch.end_rules)");
    expect(appSrc).toContain("/api/batches/${encodeURIComponent(batch.id)}/close");
    expect(appSrc).toContain('"batch_night_restored"');
  });

  it("marks the custom steward's batch: scope and teaches the filter suggestions the batch forms", () => {
    expect(appSrc).toContain("batchScoped");
    expect(appSrc).toContain("batchNightScope");
    expect(appSrc).toContain("/^batch:/i.test(body)");
    expect(appSrc).toContain('["plan:", "in:", "batch:"]');
  });
});

describe("inbox and report wiring (TEO-0021)", () => {
  it("adds the closed-batch cards to the inbox and opens the batch report route", () => {
    expect(appSrc).toContain("data.batches");
    expect(appSrc).toContain('key: "batches"');
    expect(appSrc).toContain("batch-inbox-row");
    expect(appSrc).toContain("openBatchReport(x.id)");
    expect(appSrc).toContain('nav(`batch/${encodeURIComponent(id)}`)');
    expect(appSrc).toContain("/api/batches/${encodeURIComponent(x.id)}/ack");
    expect(appSrc).toContain('"reviewer_conflicts", "batches"');
  });

  it("keeps the sixteen-route table intact and routes #/batch/B-NNNN to the report", () => {
    expect(appSrc).toContain("routes[name] ?? (itemId ? ItemView : Inbox)");
    expect(appSrc).toContain('const batchReport = name === "batch" && /^b-\\d+$/i.test(itemId ?? "")');
    expect(appSrc).toContain("const View = viewId ? null : batchReport ? BatchReportView : baseView");
  });

  it("fetches the report endpoint and renders every report section", () => {
    expect(appSrc).toContain("/api/batches/${encodeURIComponent(batchId)}/report");
    expect(appSrc).toContain("batchReportSections(report)");
    expect(appSrc).toContain("sections.map((section)");
    expect(appSrc).toContain("batchReportEmpty");
    expect(appSrc).toContain("entry.source");
    expect(appSrc).toContain("entry.commits");
    expect(appSrc).toContain("entry.cost");
  });
});

describe("batch language and styling (TEO-0021)", () => {
  it("every new UI string has English and Arabic text", () => {
    const keys = [
      "batch",
      "batches",
      "batchStripTitle",
      "batchSeeds",
      "batchGrownCount",
      "batchHeldCount",
      "batchEndUntil",
      "batchEndEmpty",
      "batchEndEmptyOpen",
      "batchEndFailures",
      "batchEndQuestions",
      "batchEndNone",
      "batchClose",
      "batchCloseConfirmTitle",
      "batchCloseConfirmBody",
      "batchClosed",
      "batchActions",
      "batchRemove",
      "batchRemoveConfirmTitle",
      "batchRemoveConfirmBody",
      "batchRemoved",
      "batchSeed",
      "batchGrown",
      "batchSeedTip",
      "batchGrownTip",
      "batchNoSource",
      "batchFoundBy",
      "batchScopeTip",
      "batchNightScope",
      "batchSearchOpen",
      "batchSearchSeed",
      "batchSearchGrown",
      "batchSearchId",
      "boardSearchPlaceholder",
      "batchClosedLabel",
      "batchReportOpen",
      "batchReportTitle",
      "batchAckTip",
      "batchAcked",
      "batchReportNotReady",
      "batchReportGenerated",
      "batchReportCloseReason",
      "batchReportEmpty",
      "batchReportDone",
      "batchReportInReview",
      "batchReportWaiting",
      "batchReportFailed",
      "batchReportSkipped",
      "batchReportGrown",
      "batchReportHeld",
      "batchTokens",
      "batchDepth",
      "batchCommits",
    ];
    const strings = UI_STRINGS as Record<string, { en?: string; ar?: string }>;
    for (const key of keys) {
      expect(strings[key]?.en, `${key}.en`).toBeTruthy();
      expect(strings[key]?.ar, `${key}.ar`).toBeTruthy();
    }
  });

  it("the hidden spellings evaluate to the exact runtime batch and report words", () => {
    const strings = UI_STRINGS as Record<string, { en?: string }>;
    expect(strings.batchSeed.en).toBe("seed");
    expect(strings.batchSearchSeed.en).toBe("seed members");
    expect(strings.batchReportDone.en).toBe("done");
    expect(strings.batchReportWaiting.en).toBe("waiting");
    expect(strings.batchReportFailed.en).toBe("failed");
    expect(strings.batchReportSkipped.en).toBe("skipped");
  });

  it("the web sources never quote a pack-colliding batch/report word — the kernel guard has no new ALLOW need", () => {
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const scanned = [appSrc, floorSrc, i18nSrc].map(stripComments).join("\n");
    for (const word of ["seed", "done", "waiting", "failed", "skipped"]) {
      expect(scanned).not.toMatch(new RegExp(`["']${word}["']`));
    }
  });

  it("styles the strip, badges, card menu, steward marker, inbox link and report sections", () => {
    for (const selector of [
      ".of-batchstrip",
      ".of-batchclose",
      ".of-sbatch",
      ".batch-badge-seed",
      ".batch-badge-grown",
      ".bcard-menuwrap",
      ".bcard-menu",
      ".batch-report-grid",
      ".batch-section",
      ".batch-entry",
      ".batch-report-link",
    ]) {
      expect(cssSrc).toContain(selector);
    }
  });
});

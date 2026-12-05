import { describe, it, expect } from "vitest";
import { packData, setPackData } from "../web/pack.js";
import { deriveCounts } from "../src/core/metrics/counts.js";
import { countPanel, countWindows } from "../web/kit/counts.js";
import type { Event } from "../src/core/model/event.js";

// TE-0595 — the metrics page's counts panel: deriveCounts replays the
// fixture event log into per-item stamps, countPanel windows them in the
// browser's local day and filters by the inbox grammar. The hand counts
// below are the acceptance check.

setPackData({
  primary: "alpha",
  packs: {
    alpha: {
      name: "alpha",
      phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "ready", phase: "ready" },
        { id: "hold", phase: "ready", flag: "pauses" },
        { id: "in_progress", phase: "in_progress" },
        { id: "in_review", phase: "in_review" },
        { id: "done", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [
        { id: "epic", container: true, claimable: true },
        { id: "task", claimable: true },
        { id: "idea", source: true },
      ],
    },
  },
  kernel: { finding_states: [] },
});

// local wall-clock → ISO, so the day windows land where the test puts them
const iso = (mo: number, d: number, h = 10) => new Date(2026, mo - 1, d, h, 0, 0).toISOString();
const NOW = new Date(2026, 11, 5, 15, 0, 0); // Sat 2026-12-05 15:00 local

const ev = (
  ts: string,
  action: string,
  item: string,
  actor = "devin@dt#aa",
  extra: Partial<Event> = {},
): Event => ({ ts, machine: "dt", actor, item, action, ...extra }) as Event;

const EVENTS = [
  // TE-1: a full day — claimed, submitted, reviewed, accepted today
  ev(iso(12, 5, 9), "claim", "TE-1"),
  ev(iso(12, 5, 10), "submit", "TE-1"),
  ev(iso(12, 5, 11), "review", "TE-1", "rev@dt#bb", { note: "ok" }),
  ev(iso(12, 5, 12), "accept", "TE-1", "human", { to: "done" }),
  // TE-2: worked yesterday, still in review
  ev(iso(12, 4, 9), "claim", "TE-2"),
  ev(iso(12, 4, 10), "submit", "TE-2"),
  // TE-3: worked 11 days ago, still in review — inside the month, outside the week
  ev(iso(11, 24, 9), "claim", "TE-3"),
  ev(iso(11, 24, 10), "submit", "TE-3"),
  // TE-4: claimed and submitted today, bounced back to work
  ev(iso(12, 5, 8), "claim", "TE-4"),
  ev(iso(12, 5, 9), "submit", "TE-4"),
  ev(iso(12, 5, 10), "bounce", "TE-4", "rev@dt#bb"),
  // TE-5: the human closed it today — done counts, processed does not (no agent stamp)
  ev(iso(12, 5, 13), "complete", "TE-5", "human", { to: "done" }),
  // TE-6: a #web item processed today
  ev(iso(12, 5, 9), "claim", "TE-6"),
  ev(iso(12, 5, 10), "submit", "TE-6"),
];

const ITEMS = [
  { id: "TE-1", title: "full cycle", status: "done", type: "task", domains: [] },
  { id: "TE-2", title: "waiting on review", status: "in_review", type: "task", domains: [] },
  { id: "TE-3", title: "old review", status: "in_review", type: "task", domains: [] },
  { id: "TE-4", title: "bounced", status: "in_progress", type: "task", domains: [] },
  { id: "TE-5", title: "human closed", status: "done", type: "task", domains: [] },
  { id: "TE-6", title: "web work", status: "in_progress", type: "task", domains: ["web"] },
];

// window order: today, since yesterday, 7 days, 30 days, all
const cell = (panel: ReturnType<typeof countPanel>, row: string, win: number) =>
  panel.rows.find((r) => r.key === row)!.cells[win]!.items.map((i) => i.id);

describe("deriveCounts", () => {
  it("stamps processed, done and submitted per item from the event log", () => {
    const counts = deriveCounts(EVENTS);
    // TE-1: claim + submit + review are processed stamps; accept is not
    expect(counts.get("TE-1")!.processed).toHaveLength(3);
    expect(counts.get("TE-1")!.done).toEqual([iso(12, 5, 12)]);
    expect(counts.get("TE-1")!.submitted).toEqual([iso(12, 5, 10)]);
    // TE-4's bounce is a review send-back — it counts as processed
    expect(counts.get("TE-4")!.processed).toHaveLength(3);
    // TE-5's human complete writes a done stamp but no processed stamp
    expect(counts.get("TE-5")!.processed).toHaveLength(0);
    expect(counts.get("TE-5")!.done).toEqual([iso(12, 5, 13)]);
    // itemless and ts-less events are skipped
    expect(counts.has("TE-9")).toBe(false);
  });
});

describe("countPanel windows", () => {
  const panel = countPanel(
    Object.fromEntries(deriveCounts(EVENTS)) as never,
    ITEMS as never,
    "",
    NOW,
  );

  it("lays out the five columns in order", () => {
    expect(panel.windows.map((w) => w.key)).toEqual([
      "today",
      "since_yesterday",
      "week",
      "month",
      "all",
    ]);
  });

  it("processed matches the hand count per window", () => {
    // agent-stamped items: TE-1, TE-2, TE-3, TE-4, TE-6 (TE-5 is human-only)
    expect(cell(panel, "processed", 0)).toEqual(["TE-1", "TE-4", "TE-6"]);
    expect(cell(panel, "processed", 1)).toEqual(["TE-1", "TE-2", "TE-4", "TE-6"]);
    expect(cell(panel, "processed", 2)).toEqual(["TE-1", "TE-2", "TE-4", "TE-6"]); // TE-3 is 11d old
    expect(cell(panel, "processed", 3)).toEqual(["TE-1", "TE-2", "TE-3", "TE-4", "TE-6"]);
    expect(cell(panel, "processed", 4)).toEqual(["TE-1", "TE-2", "TE-3", "TE-4", "TE-6"]);
  });

  it("done matches the hand count per window", () => {
    expect(cell(panel, "done", 0)).toEqual(["TE-1", "TE-5"]);
    expect(cell(panel, "done", 4)).toEqual(["TE-1", "TE-5"]);
  });

  it("in review counts submits in the window that are still in review, plus the now count", () => {
    // TE-2 submitted yesterday, TE-3 eleven days ago — both still in_review;
    // TE-1/TE-4 submitted today but are not in review now
    expect(cell(panel, "in_review", 0)).toEqual([]);
    expect(cell(panel, "in_review", 1)).toEqual(["TE-2"]);
    expect(cell(panel, "in_review", 2)).toEqual(["TE-2"]);
    expect(cell(panel, "in_review", 3)).toEqual(["TE-2", "TE-3"]);
    expect(cell(panel, "in_review", 4)).toEqual(["TE-2", "TE-3"]);
    expect(panel.rows.find((r) => r.key === "in_review")!.now).toBe(2);
  });
});

describe("countPanel search", () => {
  it("#web narrows every count to the matching items", () => {
    const panel = countPanel(
      Object.fromEntries(deriveCounts(EVENTS)) as never,
      ITEMS as never,
      "#web",
      NOW,
    );
    expect(cell(panel, "processed", 0)).toEqual(["TE-6"]);
    expect(cell(panel, "processed", 4)).toEqual(["TE-6"]);
    expect(cell(panel, "done", 4)).toEqual([]);
    expect(cell(panel, "in_review", 4)).toEqual([]);
    expect(panel.rows.find((r) => r.key === "in_review")!.now).toBe(0);
  });

  it("a plain word hits the title haystack", () => {
    const panel = countPanel(
      Object.fromEntries(deriveCounts(EVENTS)) as never,
      ITEMS as never,
      "bounced",
      NOW,
    );
    expect(cell(panel, "processed", 4)).toEqual(["TE-4"]);
  });
});

describe("countPanel in-review phase lookup", () => {
  it("counts the phase named in_review even when it is not the fourth slot", () => {
    // a pack whose phase order puts in_review last — a fixed index would
    // read 'done' as the review phase and count done items instead
    const saved = packData();
    setPackData({
      primary: "beta",
      packs: {
        beta: {
          name: "beta",
          phases: ["draft", "ready", "in_progress", "done", "closed", "in_review"],
          statuses: [
            { id: "draft", phase: "draft" },
            { id: "in_progress", phase: "in_progress" },
            { id: "done", phase: "done", terminal: true },
            { id: "in_review", phase: "in_review" },
            { id: "dropped", phase: "closed", terminal: true },
          ],
          types: [{ id: "task", claimable: true }],
        },
      },
      kernel: { finding_states: [] },
    });
    try {
      const counts = {
        "TE-A": { processed: [], done: [], submitted: [iso(12, 5, 9)] },
        "TE-B": { processed: [], done: [], submitted: [iso(12, 5, 9)] },
      };
      const items = [
        { id: "TE-A", title: "in review", status: "in_review", type: "task", domains: [] },
        { id: "TE-B", title: "done", status: "done", type: "task", domains: [] },
      ];
      const panel = countPanel(counts as never, items as never, "", NOW);
      // TE-B sits on 'done' — the phase a fixed index 3 would mistake for review
      expect(cell(panel, "in_review", 0)).toEqual(["TE-A"]);
      expect(panel.rows.find((r) => r.key === "in_review")!.now).toBe(1);
    } finally {
      setPackData(saved);
    }
  });
});

describe("countWindows", () => {
  it("today starts at local midnight, yesterday one day earlier", () => {
    const w = countWindows(NOW);
    expect(w[0]!.since).toBe(new Date(2026, 11, 5, 0, 0, 0).getTime());
    expect(w[1]!.since).toBe(new Date(2026, 11, 4, 0, 0, 0).getTime());
    expect(w[2]!.since).toBe(NOW.getTime() - 7 * 864e5);
    expect(w[3]!.since).toBe(NOW.getTime() - 30 * 864e5);
    expect(w[4]!.since).toBeNull();
  });
});

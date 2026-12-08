import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOffset, effectiveDate, dateFlags, dateFlagNames, attentionFlags } from "./dates.js";
import { FakeClock } from "./clock.js";
import { validatePack, PackError, type Pack } from "../pack/load.js";
import { transition, type Actor, type TransitionCtx } from "../state/machine.js";
import { InvalidTransitionError } from "../model/errors.js";
import { ItemMeta } from "../model/item.js";
import { Index } from "../index/index.js";
import { dateFieldFindings } from "../validate/validate.js";

const DAY = 86_400_000;

/** A minimal pack carrying one date field with a drives block. */
const packRaw = (): Record<string, unknown> => ({
  name: "datepack",
  version: "0.0.1",
  phases: ["ready", "done"],
  statuses: [
    { id: "ready", phase: "ready" },
    { id: "done", phase: "done", terminal: true },
  ],
  turn: { human: ["ready"], agent: ["done"] },
  actors: ["agent", "human"],
  types: [{ id: "task", claimable: true }],
  transitions: [
    { action: "complete", from: ["ready"], to: "done", by: "human", when: ["expired"] },
  ],
  fields: {
    id: { kind: "string" },
    type: { kind: "enum", values_ref: "types" },
    title: { kind: "string" },
    status: { kind: "enum", values_ref: "statuses", default: "ready" },
    due: {
      kind: "date",
      optional: true,
      drives: { flags: { due_soon: "-7d", expired: "0d" } },
    },
  },
});
const pack = validatePack(packRaw(), "test.yaml");

const DUE = Date.parse("2026-11-05T00:00:00Z");

describe("parseOffset", () => {
  it("reads signed durations", () => {
    expect(parseOffset("-7d")).toBe(-7 * DAY);
    expect(parseOffset("0d")).toBe(0);
    expect(parseOffset("+12h")).toBe(12 * 3_600_000);
    expect(parseOffset("30m")).toBe(30 * 60_000);
  });
});

describe("dateFlags", () => {
  it("arms the approach flag in its window, the expiry flag after the date", () => {
    const node = { due: "2026-11-05" };
    expect(dateFlags(pack, node, DUE - 8 * DAY)).toEqual([]);
    expect(dateFlags(pack, node, DUE - 7 * DAY)).toEqual(["due_soon"]);
    expect(dateFlags(pack, node, DUE - DAY)).toEqual(["due_soon"]);
    expect(dateFlags(pack, node, DUE)).toEqual(["expired"]);
    expect(dateFlags(pack, node, DUE + DAY)).toEqual(["expired"]);
  });

  it("drives flags off an array-of-object member date", () => {
    const p = validatePack(
      {
        ...packRaw(),
        transitions: [{ action: "complete", from: ["ready"], to: "done", by: "human" }],
        fields: {
          ...(packRaw().fields as object),
          milestones: {
            kind: "array",
            items: "object",
            optional: true,
            drives: { member: "when", flags: { m_soon: "-2d", m_late: "0d" } },
          },
        },
      },
      "test.yaml",
    );
    const node = { milestones: [{ name: "m1", when: "2026-11-05" }] };
    expect(dateFlags(p, node, DUE - 3 * DAY)).toEqual([]);
    expect(dateFlags(p, node, DUE - DAY)).toEqual(["m_soon"]);
    expect(dateFlags(p, node, DUE + DAY)).toEqual(["m_late"]);
  });

  it("an absent or unparseable date drives nothing", () => {
    expect(dateFlags(pack, {}, DUE)).toEqual([]);
    expect(dateFlags(pack, { due: "not a date" }, DUE)).toEqual([]);
  });
});

describe("recur", () => {
  const recurring = validatePack(
    {
      ...packRaw(),
      transitions: [{ action: "complete", from: ["ready"], to: "done", by: "human" }],
      fields: {
        ...(packRaw().fields as object),
        due: {
          kind: "date",
          optional: true,
          drives: { flags: { due_soon: "-7d", expired: "0d" }, recur: "30d" },
        },
      },
    },
    "test.yaml",
  );

  it("moves the effective date forward by the period after expiry", () => {
    expect(effectiveDate(DUE, DUE - 5 * DAY, 30 * DAY)).toBeUndefined();
    expect(effectiveDate(DUE, DUE + 10 * DAY, 30 * DAY)).toBe(DUE);
    expect(effectiveDate(DUE, DUE + 30 * DAY, 30 * DAY)).toBe(DUE + 30 * DAY);
    expect(effectiveDate(DUE, DUE + 65 * DAY, 30 * DAY)).toBe(DUE + 60 * DAY);
  });

  it("re-arms the approach flag for the next occurrence", () => {
    const node = { due: "2026-11-05" };
    // inside the first trailing period the expiry flag holds
    expect(dateFlags(recurring, node, DUE + 10 * DAY)).toEqual(["expired"]);
    // the next occurrence (DUE + 60d) is still outside the -7d window
    expect(dateFlags(recurring, node, DUE + 40 * DAY)).toEqual(["expired"]);
    // inside its window the approach flag re-arms — the expiry flag
    // yields so the two never show together
    expect(dateFlags(recurring, node, DUE + 54 * DAY)).toEqual(["due_soon"]);
    expect(dateFlags(recurring, node, DUE + 60 * DAY)).toEqual(["expired"]);
  });

  it("a 0d flag under recur clears for the approach window and re-arms at each occurrence", () => {
    const node = { due: "2026-11-05" };
    // occurrence 1 (DUE) passed; occurrence 2 is DUE+30d, its -7d
    // window opens at DUE+23d — the expiry flag yields there
    expect(dateFlags(recurring, node, DUE + 20 * DAY)).toEqual(["expired"]);
    expect(dateFlags(recurring, node, DUE + 23 * DAY)).toEqual(["due_soon"]);
    // occurrence 2 arrives: the expiry flag re-arms for the next cycle
    expect(dateFlags(recurring, node, DUE + 30 * DAY)).toEqual(["expired"]);
    // and the same yield repeats before occurrence 3 (DUE+60d, window
    // from DUE+53d)
    expect(dateFlags(recurring, node, DUE + 52 * DAY)).toEqual(["expired"]);
    expect(dateFlags(recurring, node, DUE + 55 * DAY)).toEqual(["due_soon"]);
    expect(dateFlags(recurring, node, DUE + 90 * DAY)).toEqual(["expired"]);
  });

  it("a recur field with only a 0d flag holds it across occurrences", () => {
    const deadlineOnly = validatePack(
      {
        ...packRaw(),
        transitions: [{ action: "complete", from: ["ready"], to: "done", by: "human" }],
        fields: {
          ...(packRaw().fields as object),
          due: {
            kind: "date",
            optional: true,
            drives: { flags: { expired: "0d" }, recur: "30d" },
          },
        },
      },
      "test.yaml",
    );
    const node = { due: "2026-11-05" };
    expect(dateFlags(deadlineOnly, node, DUE + 10 * DAY)).toEqual(["expired"]);
    expect(dateFlags(deadlineOnly, node, DUE + 45 * DAY)).toEqual(["expired"]);
  });
});

describe("validatePack drives rules", () => {
  it("a drives flag name is a legal `when`", () => {
    expect(() => validatePack(packRaw(), "test.yaml")).not.toThrow();
    // the kernel's remind_at contributes remind_due (TE-0646)
    expect(dateFlagNames(pack)).toEqual(new Set(["remind_due", "due_soon", "expired"]));
  });

  it("the object form with attention validates beside the plain string form", () => {
    const r = packRaw();
    const fields = r.fields as Record<string, Record<string, unknown>>;
    fields.due = {
      kind: "date",
      optional: true,
      drives: { flags: { due_soon: { offset: "-7d", attention: true }, expired: "0d" } },
    };
    const p = validatePack(r, "test.yaml");
    expect(p.fields.due.drives?.flags.due_soon).toEqual({ offset: "-7d", attention: true });
    expect(p.fields.due.drives?.flags.expired).toBe("0d");
    const node = { due: "2026-11-05" };
    expect(dateFlags(p, node, DUE - DAY)).toEqual(["due_soon"]);
    expect(attentionFlags(p, node, DUE - DAY)).toEqual([
      { flag: "due_soon", field: "due", date: new Date(DUE).toISOString() },
    ]);
  });

  it("refuses an incomplete or wrongly marked object form", () => {
    for (const value of [
      { offset: "-7d" },
      { offset: "-7d", attention: false },
      { offset: "next week", attention: true },
      { offset: "-7d", attention: true, sparkle: true },
    ]) {
      const r = packRaw();
      const fields = r.fields as Record<string, Record<string, unknown>>;
      fields.due = { kind: "date", optional: true, drives: { flags: { due_soon: value } } };
      expect(() => validatePack(r, "test.yaml"), JSON.stringify(value)).toThrow(PackError);
    }
  });

  it("still refuses an unknown `when` name", () => {
    const r = packRaw();
    (r.transitions as Array<{ when: string[] }>)[0].when = ["sparkle"];
    expect(() => validatePack(r, "test.yaml")).toThrow(/unknown condition 'sparkle'/);
  });

  it("refuses drives on a non-date field", () => {
    const r = packRaw();
    const fields = r.fields as Record<string, Record<string, unknown>>;
    fields.title = { kind: "string", drives: { flags: { x: "0d" } } };
    expect(() => validatePack(r, "test.yaml")).toThrow(/drives belongs on a date field/);
  });

  it("refuses drives member on a plain date field, and a member-less array drives", () => {
    const r = packRaw();
    const fields = r.fields as Record<string, Record<string, unknown>>;
    fields.due = { kind: "date", optional: true, drives: { member: "x", flags: { x: "0d" } } };
    expect(() => validatePack(r, "test.yaml")).toThrow(/member is for array-of-object fields/);
    const r2 = packRaw();
    const fields2 = r2.fields as Record<string, Record<string, unknown>>;
    fields2.milestones = { kind: "array", items: "object", drives: { flags: { x: "0d" } } };
    expect(() => validatePack(r2, "test.yaml")).toThrow(/drives needs member/);
  });

  it("refuses a drives flag name colliding with a when condition", () => {
    const r = packRaw();
    (r as Record<string, unknown>).conditions = { expired: { field: "due", present: true } };
    expect(() => validatePack(r, "test.yaml")).toThrow(/already a when condition/);
  });

  it("refuses unknown keys in the drives block", () => {
    const r = packRaw();
    const fields = r.fields as Record<string, Record<string, unknown>>;
    fields.due = {
      kind: "date",
      optional: true,
      drives: { flags: { x: "0d" }, sparkle: true },
    };
    expect(() => validatePack(r, "test.yaml")).toThrow(PackError);
  });
});

describe("the transition gate", () => {
  const human: Actor = { kind: "human", session: "human", machine: "desktop" };
  const ctx = (now: string): TransitionCtx => ({ now });
  const meta = () =>
    ItemMeta.parse({ id: "T-0001", type: "task", title: "t", status: "ready", due: "2026-11-05" });

  it("a `when` date flag refuses the transition before the date and admits it after", () => {
    expect(() => transition(meta(), { type: "complete" }, human, ctx("2026-11-01T00:00:00Z"), pack)).toThrow(
      InvalidTransitionError,
    );
    const r = transition(meta(), { type: "complete" }, human, ctx("2026-11-06T00:00:00Z"), pack);
    expect(r.meta.status).toBe("done");
  });
});

describe("the index derives flags off the Clock", () => {
  let dir: string;
  let plans: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "te-dates-"));
    plans = join(dir, ".teamengage");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const writeItem = (id: string, fields: Record<string, string>) => {
    const prefix = id.split("-")[0];
    mkdirSync(join(plans, "items", prefix), { recursive: true });
    const fm = Object.entries({ id, type: "task", title: `"${id} t"`, status: "ready", ...fields })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");
    writeFileSync(join(plans, "items", prefix, `${id}.md`), `---\n${fm}\n---\n\n## Summary\nx\n`);
  };

  it("a FakeClock moves a node through no flag → approach → expiry, nothing stored", async () => {
    writeItem("T-0001", { due: "2026-11-05" });
    const clock = new FakeClock("2026-10-20T00:00:00Z");
    const registry = new Map<string, Pack>([["datepack", pack]]);
    const load = () => Index.load(plans, undefined, "datepack", registry, clock);

    let idx = await load();
    expect(idx.get("T-0001")!.date_flags).toEqual([]);

    clock.advance(9 * DAY); // 2026-10-29 — inside the -7d window
    idx = await load();
    expect(idx.get("T-0001")!.date_flags).toEqual(["due_soon"]);

    clock.advance(7 * DAY); // 2026-11-05 — the date itself
    idx = await load();
    expect(idx.get("T-0001")!.date_flags).toEqual(["expired"]);

    // nothing was written — the stored file carries the date alone
    const stored = readFileSync(join(plans, "items", "T", "T-0001.md"), "utf8");
    expect(stored).not.toMatch(/due_soon|expired/);
  });

  it("attention flags derive at read time and a forward date removes them", async () => {
    const raw = packRaw();
    const fields = raw.fields as Record<string, Record<string, unknown>>;
    fields.due = {
      kind: "date",
      optional: true,
      drives: { flags: { due_soon: { offset: "-7d", attention: true }, expired: "0d" } },
    };
    const attentionPack = validatePack(raw, "test.yaml");
    writeItem("T-0003", { due: "2026-11-05" });
    const clock = new FakeClock("2026-10-20T00:00:00Z");
    const registry = new Map<string, Pack>([["datepack", attentionPack]]);
    const idx = await Index.load(plans, undefined, "datepack", registry, clock);
    const itemPath = join(plans, "items", "T", "T-0003.md");

    expect(idx.attentionFlags(idx.get("T-0003")!)).toEqual([]);

    clock.advance(9 * DAY); // inside the -7d window — no reload, the read itself moves
    expect(idx.attentionFlags(idx.get("T-0003")!)).toEqual([
      { flag: "due_soon", field: "due", date: new Date(DUE).toISOString() },
    ]);

    writeItem("T-0003", { due: "2026-12-05" });
    await idx.upsertFile(itemPath);
    expect(idx.attentionFlags(idx.get("T-0003")!)).toEqual([]);

    writeItem("T-0003", {});
    await idx.upsertFile(itemPath);
    expect(idx.attentionFlags(idx.get("T-0003")!)).toEqual([]);
  });

  it("an unparseable date is a validation finding, never a load refusal", async () => {
    writeItem("T-0002", { due: '"next week"' });
    const idx = await Index.load(plans, undefined, "datepack", new Map([["datepack", pack]]));
    const it = idx.get("T-0002")!;
    expect(it.date_flags).toEqual([]);
    const f = dateFieldFindings(idx).filter((x) => x.item === "T-0002");
    expect(f).toHaveLength(1);
    expect(f[0].kind).toBe("date_value");
    expect(f[0].message).toMatch(/'due'/);
  });
});

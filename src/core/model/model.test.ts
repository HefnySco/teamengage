import { describe, it, expect } from "vitest";
import {
  ItemMeta,
  Claim,
  DecisionMeta,
  Event,
  Session,
  WorkspaceConfig,
  ResourceConfig,
  WorkspacesRegistry,
  ItemRef,
  TargetRef,
  turnOf,
  isStale,
  parseDuration,
  RunConfig,
  runCoderCommands,
  ConflictError,
  ForbiddenError,
  InvalidTransitionError,
  ClaimRefusedError,
  NotFoundError,
  ConflictMarkersError,
  ValidationError,
  Actor,
  actorLiveness,
  actorOfSession,
  modelFamily,
} from "./index.js";
import { FakeClock } from "../clock/clock.js";

const validItem = {
  id: "GL-0013",
  type: "task",
  title: "Mission re-run resets sequence tracking",
  status: "in_progress",
  project: "global",
  targets: ["@mavlink:src/mission/**", "@rpi-field:config/**"],
  depends_on: ["GL-0012", "mcp:SL-0007"],
  parent: "DE-0003",
  priority: 2,
  version: 7,
  created: "2026-09-20",
  updated: "2026-10-08",
};

describe("ItemMeta", () => {
  it("accepts a full valid item", () => {
    const m = ItemMeta.parse(validItem);
    expect(m.id).toBe("GL-0013");
    expect(m.depends_on).toHaveLength(2);
  });

  it("accepts a minimal item and applies defaults", () => {
    const m = ItemMeta.parse({ id: "TE-0001", type: "epic", title: "x" });
    expect(m.status).toBe("draft");
    expect(m.version).toBe(1);
    expect(m.targets).toEqual([]);
  });

  it("preserves unknown frontmatter fields", () => {
    const m = ItemMeta.parse({ ...validItem, custom_field: { a: 1 }, x_note: "keep me" });
    expect((m as Record<string, unknown>).custom_field).toEqual({ a: 1 });
    expect((m as Record<string, unknown>).x_note).toBe("keep me");
  });

  it.each([
    [{ status: "blocked" }, "bad status"],
    [{ status: "doing" }, "bad status"],
    [{ id: "gl-0013" }, "bad id"],
    [{ id: "GL0013" }, "bad id"],
    [{ type: "chore" }, "bad type"],
    [{ title: "" }, "empty title"],
    [{ depends_on: ["gl-0012"] }, "bad ref"],
    [{ targets: ["mavlink:src/**"] }, "target missing @"],
    [{ version: 0 }, "bad version"],
  ])("rejects %o (%s)", (patch) => {
    expect(() => ItemMeta.parse({ ...validItem, ...patch })).toThrow();
  });

  it("turn derivation matches DESIGN §5", () => {
    expect(turnOf("draft")).toBe("human");
    expect(turnOf("in_review")).toBe("human");
    expect(turnOf("waiting")).toBe("human");
    expect(turnOf("ready")).toBe("agent");
    expect(turnOf("in_progress")).toBe("agent");
    expect(turnOf("done")).toBe("agent");
  });
});

describe("refs", () => {
  it.each(["MP-0042", "mcp:SL-0007", "TE-1"])("ItemRef accepts %s", (r) => {
    expect(ItemRef.parse(r)).toBe(r);
  });
  it.each(["MP0042", "mp-0042", "MCP:SL-0007", "x:y:z"])("ItemRef rejects %s", (r) => {
    expect(() => ItemRef.parse(r)).toThrow();
  });
  it.each(["@mavlink", "@rpi-field:config/**", "@docs:~/a b"])("TargetRef accepts %s", (r) => {
    expect(TargetRef.parse(r)).toBe(r);
  });
  it.each(["mavlink", "@UPPER:x", "@"])("TargetRef rejects %s", (r) => {
    expect(() => TargetRef.parse(r)).toThrow();
  });
});

describe("Claim", () => {
  const valid = {
    item: "GL-0013",
    holder: "claude-code@desktop#a1f3",
    actor: "agent",
    machine: "desktop",
    targets: ["@mavlink:src/mission/**"],
    claimed_at: "2026-10-08T09:00:00Z",
    last_seen: "2026-10-08T09:30:00Z",
  };
  it("accepts a valid claim", () => {
    expect(Claim.parse(valid).item).toBe("GL-0013");
  });
  it("accepts human claims and flags", () => {
    const c = Claim.parse({ ...valid, holder: "human", actor: "human", conflicted: true });
    expect(c.actor).toBe("human");
    expect(c.conflicted).toBe(true);
  });
  it("rejects bad item id and actor kind", () => {
    expect(() => Claim.parse({ ...valid, item: "bad" })).toThrow();
    expect(() => Claim.parse({ ...valid, actor: "robot" })).toThrow();
  });
  it("stale computation uses last_seen + stale_after", () => {
    const c = Claim.parse(valid);
    const t = Date.parse("2026-10-09T10:00:00Z");
    expect(isStale(c, 86_400_000, t)).toBe(true);
    expect(isStale(c, 90_000_000, t)).toBe(false);
    expect(isStale({ ...c, conflicted: true }, 1, t)).toBe(false);
  });
});

describe("DecisionMeta / Event / Session", () => {
  it("decision requires D-id and item ref", () => {
    expect(
      DecisionMeta.parse({ id: "D-0007", title: "use X", item: "GL-0013" }).id,
    ).toBe("D-0007");
    expect(() => DecisionMeta.parse({ id: "GL-0007", title: "x", item: "GL-0013" })).toThrow();
    expect(() => DecisionMeta.parse({ id: "D-7", title: "x", item: "bad ref" })).toThrow();
  });
  it("event round-trips and tolerates extra keys", () => {
    const e = Event.parse({
      ts: "2026-10-08T09:12:00Z",
      machine: "desktop",
      actor: "claude-code@desktop#a1f3",
      item: "GL-0013",
      action: "claim",
      extra: "kept",
    });
    expect(e.action).toBe("claim");
    expect((e as Record<string, unknown>).extra).toBe("kept");
  });
  it("session shape", () => {
    const s = Session.parse({
      id: "gemini-cli@desktop#77b0",
      agent: "gemini-cli",
      machine: "desktop",
      connected_at: "2026-10-08T09:00:00Z",
      last_seen: "2026-10-08T09:00:00Z",
    });
    expect(s.machine).toBe("desktop");
  });
});

describe("Actor (TE-0385 / K4)", () => {
  const sessionRecord = {
    id: "claude-code@desktop#a1f3",
    agent: "claude-code",
    machine: "desktop",
    connected_at: "2026-10-08T09:00:00Z",
    last_seen: "2026-10-08T09:30:00Z",
    pid: 4321,
    tier: "standard" as const,
    role: "coder" as const,
    model: "claude-sonnet-5-5",
    label: "GL-0013",
  };

  it("a Session validates as an Actor — one record", () => {
    const a = Actor.parse(actorOfSession(Session.parse(sessionRecord)));
    expect(a.kind).toBe("agent");
    expect(a.session).toBe(sessionRecord.id);
    expect(a.machine).toBe("desktop");
    expect(a.tier).toBe("standard");
    expect(a.model).toBe("claude-sonnet-5-5");
    expect(a.role).toBe("coder");
  });

  it("the fixed actors validate too", () => {
    expect(Actor.parse({ kind: "human", session: "human", machine: "desktop" }).kind).toBe("human");
    expect(Actor.parse({ kind: "daemon", session: "daemon", machine: "desktop" }).kind).toBe("daemon");
    expect(() => Actor.parse({ kind: "robot", session: "x", machine: "m" })).toThrow();
  });

  it("a session record written before the Actor change loads unchanged — no migration", () => {
    // the pre-change stored shape: every field a Session file carried then
    const s = Session.parse(sessionRecord);
    expect(s.id).toBe(sessionRecord.id);
    expect(s.role).toBe("coder");
    // and it still projects to a valid Actor
    expect(() => Actor.parse(actorOfSession(s))).not.toThrow();
  });

  it("liveness moves live → away → dead off the observation and the Clock", () => {
    const clock = new FakeClock("2026-10-08T12:00:00Z");
    const seen = { value: true, observed_at: "2026-10-08T12:00:00Z" };
    expect(actorLiveness(seen, 60_000, clock)).toBe("live");
    clock.advance(61_000);
    expect(actorLiveness(seen, 60_000, clock)).toBe("away");
    clock.advance(60_000);
    expect(actorLiveness({ value: false, observed_at: clock.iso() }, 60_000, clock)).toBe("dead");
    expect(actorLiveness(undefined, 60_000, clock)).toBe("dead");
  });
});

describe("RunConfig reviewer entries (TE-0872)", () => {
  it("accepts run.reviewer as a string and keeps the old single-command shape", () => {
    const parsed = RunConfig.parse({ reviewer: "claude -p --model sonnet" });
    expect(parsed.reviewer).toBe("claude -p --model sonnet");
    expect(parsed.reviewer_backups).toEqual([]);
  });

  it("accepts run.reviewer as an ordered list: first is the default, the rest are backups", () => {
    const parsed = RunConfig.parse({
      reviewer: [
        "claude -p --model claude-sonnet-5-6",
        "devin -p --model swe-2-1-high",
        "devin -p --model swe-2-1-max",
      ],
    });
    expect(parsed.reviewer).toBe("claude -p --model claude-sonnet-5-6");
    expect(parsed.reviewer_backups).toEqual([
      "devin -p --model swe-2-1-high",
      "devin -p --model swe-2-1-max",
    ]);
  });

  it("keeps the ordered entries when machine.yaml's parsed run block is parsed again", () => {
    const once = RunConfig.parse({
      reviewer: ["claude -p --model claude-sonnet-5-6", "devin -p --model swe-2-1-high"],
    });
    const twice = RunConfig.parse(once);
    expect(twice.reviewer).toBe("claude -p --model claude-sonnet-5-6");
    expect(twice.reviewer_backups).toEqual(["devin -p --model swe-2-1-high"]);
  });

  it("refuses an empty reviewer list", () => {
    expect(() => RunConfig.parse({ reviewer: [] })).toThrow();
  });
});

describe("RunConfig coder entries (TEO-0005)", () => {
  it("accepts run.coder as a string and keeps the old single-command shape", () => {
    const parsed = RunConfig.parse({ coder: "devin -p --model swe-2-high" });
    expect(parsed.coder).toBe("devin -p --model swe-2-high");
    expect(parsed.coder_tier).toBeUndefined();
    expect(parsed.coder_backups).toEqual([]);
    expect(runCoderCommands(parsed)).toEqual([{ command: "devin -p --model swe-2-high" }]);
  });

  it("accepts run.coder as an ordered list of entries with command and optional tier", () => {
    const parsed = RunConfig.parse({
      coder: [
        { command: "claude -p --model claude-opus-5-6", tier: "heavy" },
        { command: "devin -p --model swe-2-1-high", tier: "heavy" },
        { command: "devin -p --model swe-2-flash-medium" },
      ],
    });
    expect(parsed.coder).toBe("claude -p --model claude-opus-5-6");
    expect(parsed.coder_tier).toBe("heavy");
    expect(parsed.coder_backups).toEqual([
      { command: "devin -p --model swe-2-1-high", tier: "heavy" },
      { command: "devin -p --model swe-2-flash-medium" },
    ]);
    expect(runCoderCommands(parsed)).toEqual([
      { command: "claude -p --model claude-opus-5-6", tier: "heavy" },
      { command: "devin -p --model swe-2-1-high", tier: "heavy" },
      { command: "devin -p --model swe-2-flash-medium" },
    ]);
  });

  it("keeps the ordered entries when machine.yaml's parsed run block is parsed again", () => {
    const once = RunConfig.parse({
      coder: [
        { command: "claude -p --model claude-opus-5-6", tier: "heavy" },
        { command: "devin -p --model swe-2-1-high", tier: "heavy" },
      ],
    });
    const twice = RunConfig.parse(once);
    expect(twice.coder).toBe("claude -p --model claude-opus-5-6");
    expect(twice.coder_tier).toBe("heavy");
    expect(twice.coder_backups).toEqual([{ command: "devin -p --model swe-2-1-high", tier: "heavy" }]);
  });

  it("refuses an empty coder list", () => {
    expect(() => RunConfig.parse({ coder: [] })).toThrow();
  });
});

describe("WorkspaceConfig / ResourceConfig", () => {
  it("parses the DESIGN §4 sample shape", () => {
    const ws = WorkspaceConfig.parse({
      name: "droneengage",
      prefix: "DE",
      plans: "Tasks",
      projects: { mission_planner: { prefix: "MP" }, global: { prefix: "GL" } },
      resources: {
        mavlink: { kind: "git", path: "droneengage_mavlink", base: "master" },
        sdk: { kind: "git", url: "git@github.com:x/y.git" },
        "rpi-field": { kind: "ssh", host: "pi@rpi4.local", path: "/home/pi/de" },
        docs: { kind: "folder", path: "~/Documents/de_specs" },
        wiki: { kind: "url", url: "https://vps.example.com/" },
      },
      links: { mcp: "~/code/mcp" },
    });
    expect(ws.sync).toBe("manual");
    expect(ws.stale_after).toBe("24h");
    expect(ws.resources["rpi-field"].kind).toBe("ssh");
  });

  it("rejects unknown resource kind and incomplete git resource", () => {
    expect(() => ResourceConfig.parse({ kind: "ftp", path: "x" })).toThrow();
    expect(() => ResourceConfig.parse({ kind: "git" })).toThrow();
    expect(() => ResourceConfig.parse({ kind: "ssh", host: "h" })).toThrow();
  });

  it("defaults plans/sync/stale_after", () => {
    const ws = WorkspaceConfig.parse({ name: "x", prefix: "X" });
    expect(ws.plans).toBe(".teamengage");
    expect(ws.sync).toBe("manual");
  });

  it("domains without cross_cutting load unchanged; the flag round-trips", () => {
    const ws = WorkspaceConfig.parse({
      name: "x",
      prefix: "X",
      domains: {
        security: { description: "sec", keywords: ["sec"] },
        plain: {},
        flagged: { cross_cutting: true },
      },
    });
    expect(ws.domains.security).toEqual({ description: "sec", keywords: ["sec"] });
    expect(ws.domains.plain).toEqual({});
    expect(ws.domains.flagged.cross_cutting).toBe(true);
  });

  it("rejects lowercase prefix", () => {
    expect(() => WorkspaceConfig.parse({ name: "x", prefix: "de" })).toThrow();
  });

  it("registry entries carry per-machine path overrides", () => {
    const reg = WorkspacesRegistry.parse({
      workspaces: {
        droneengage: { root: "~/de_code", overrides: { andruav: { path: "/other/path" } } },
      },
    });
    expect(reg.workspaces.droneengage.overrides?.andruav.path).toBe("/other/path");
  });
});

describe("parseDuration", () => {
  it.each([
    ["24h", 86_400_000],
    ["30m", 1_800_000],
    ["7d", 604_800_000],
    ["90s", 90_000],
    ["500ms", 500],
  ])("%s → %d", (s, ms) => {
    expect(parseDuration(s)).toBe(ms);
  });
  it("rejects garbage", () => {
    expect(() => parseDuration("soon")).toThrow();
    expect(() => parseDuration("24")).toThrow();
  });
});

describe("modelFamily", () => {
  it.each([
    ["swe-2-flash-medium", "swe"],
    ["swe-2-high", "swe"],
    ["swe-2-max", "swe"],
    ["swe-2-1-high", "swe"],
    ["claude-sonnet-5-6", "sonnet"],
    ["claude-sonnet-5.6", "sonnet"],
    ["claude-sonnet-5-6-medium", "sonnet"],
    ["sonnet", "sonnet"],
    ["claude-opus-5-6", "opus"],
    ["claude-haiku-4-5", "haiku"],
    ["gemini-2.5-pro", "gemini"],
  ])("%s → %s", (model, family) => {
    expect(modelFamily(model)).toBe(family);
  });

  it("keeps an unknown id's full normalized name", () => {
    expect(modelFamily("model-x")).toBe("model-x");
    expect(modelFamily("model.x")).toBe("model-x");
    expect(modelFamily("model-x")).not.toBe(modelFamily("model-y"));
  });
});

describe("errors", () => {
  it("each error carries its code", () => {
    expect(new ConflictError("x").code).toBe("CONFLICT");
    expect(new NotFoundError("x").code).toBe("NOT_FOUND");
    expect(new ForbiddenError("x").code).toBe("FORBIDDEN");
    expect(new InvalidTransitionError("x", "ready", "accept").code).toBe("INVALID_TRANSITION");
    expect(new ClaimRefusedError("x", "a@b#1", "desktop", "@r").code).toBe("CLAIM_REFUSED");
    expect(new ValidationError("x").code).toBe("VALIDATION");
    expect(new ConflictMarkersError("f.md").code).toBe("CONFLICT_MARKERS");
  });
});

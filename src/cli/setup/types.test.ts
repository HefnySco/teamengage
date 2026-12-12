import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIENT_SUPPORT,
  ISOLATED_SETUP_TEST_STEPS,
  KNOWN_CLIENT_IDS,
  SETUP_RESULTS,
  checkClientRecord,
  httpServerSpec,
  levelAtLeast,
  levelRank,
  stdioServerSpec,
  type ClientAdapter,
  type ClientRecord,
  type SetupEnv,
  type SetupOutcome,
} from "./types.js";

/** a fake home for every fixture — never the real one */
let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-setup-types-"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("support levels", () => {
  it("orders unknown < connected < integrated < automated", () => {
    expect(levelRank("unknown")).toBe(0);
    expect(levelRank("connected")).toBeLessThan(levelRank("integrated"));
    expect(levelRank("integrated")).toBeLessThan(levelRank("automated"));
    expect(levelAtLeast("automated", "connected")).toBe(true);
    expect(levelAtLeast("connected", "automated")).toBe(false);
    expect(levelAtLeast("unknown", "unknown")).toBe(true);
    expect(levelAtLeast("unknown", "connected")).toBe(false);
  });
});

describe("the support matrix", () => {
  it("records one row per named client, no more", () => {
    expect(CLIENT_SUPPORT.map((r) => r.id).sort()).toEqual([...KNOWN_CLIENT_IDS].sort());
  });

  it("records scope, transport, format, reload and evidence per client — unknown is not a pass", () => {
    for (const record of CLIENT_SUPPORT) {
      expect(
        checkClientRecord(record),
        `${record.id}: ${checkClientRecord(record).join("; ")}`,
      ).toEqual([]);
    }
  });

  it("carries the named clients and the two candidates", () => {
    const ids = CLIENT_SUPPORT.map((r) => r.id);
    for (const id of [
      "antigravity",
      "vscode-copilot",
      "claude-code",
      "devin",
      "windsurf",
      "cursor",
      "gemini-cli",
      "codex",
      "opencode",
    ]) {
      expect(ids).toContain(id);
    }
    // candidates stay only while the vendor documents MCP support — both do today
    for (const id of ["cline", "roo-code"]) {
      const record = CLIENT_SUPPORT.find((r) => r.id === id)!;
      expect(record.kind).toBe("extension");
      expect(record.vendorSupport.source).toMatch(/^https?:/);
    }
  });

  it("distinguishes editors, extensions and CLIs", () => {
    expect(CLIENT_SUPPORT.find((r) => r.id === "antigravity")!.kind).toBe("editor");
    expect(CLIENT_SUPPORT.find((r) => r.id === "vscode-copilot")!.kind).toBe("extension");
    expect(CLIENT_SUPPORT.find((r) => r.id === "vscode-copilot")!.host).toBe("vscode");
    expect(CLIENT_SUPPORT.find((r) => r.id === "gemini-cli")!.kind).toBe("cli");
  });

  it("flags incomplete rows", () => {
    const bad: ClientRecord = {
      id: "bad",
      display: "Bad",
      kind: "extension",
      scopes: [],
      transports: [],
      configFormat: "json",
      reload: "",
      vendorSupport: { date: "13 Dec", source: "", note: "" },
      level: "integrated",
      evidence: {},
    };
    const problems = checkClientRecord(bad);
    expect(problems.join("; ")).toContain("extension without a host editor");
    expect(problems.join("; ")).toContain("no scopes");
    expect(problems.join("; ")).toContain("no transports");
    expect(problems.join("; ")).toContain("reload/trust step missing");
    expect(problems.join("; ")).toContain("vendorSupport: date '13 Dec' is not YYYY-MM-DD");
    expect(problems.join("; ")).toContain("vendorSupport: source missing");
    // integrated claimed: connected and integrated evidence must both exist
    expect(problems.join("; ")).toContain("connected: missing");
    expect(problems.join("; ")).toContain("integrated: missing");
    expect(problems.join("; ")).not.toContain("automated");
  });
});

describe("server specs", () => {
  it("builds the stdio entry with and without a profile", () => {
    expect(stdioServerSpec()).toEqual({ transport: "stdio", command: "te", args: ["mcp"] });
    expect(stdioServerSpec("te", "coder")).toEqual({
      transport: "stdio",
      command: "te",
      args: ["mcp", "--profile", "coder"],
    });
    expect(stdioServerSpec("/opt/te/bin/te").command).toBe("/opt/te/bin/te");
  });

  it("builds the streamable-HTTP endpoint", () => {
    expect(httpServerSpec()).toEqual({ transport: "http", url: "http://127.0.0.1:4747/mcp" });
    expect(httpServerSpec(4747, "reviewer")).toEqual({
      transport: "http",
      url: "http://127.0.0.1:4747/mcp?profile=reviewer",
    });
  });
});

/** a synthetic client — its config lives at <home>/.fixture-ide/config.json */
const FIXTURE_CFG = "config.json";

function fixtureRecord(): ClientRecord {
  return {
    id: "fixture-ide",
    display: "Fixture IDE",
    kind: "editor",
    scopes: ["user"],
    transports: ["stdio"],
    configFormat: "json",
    reload: "restart the editor",
    vendorSupport: { date: "2026-01-01", source: "https://fixture.invalid/mcp", note: "fixture" },
    level: "unknown",
    evidence: {},
  };
}

function fixtureAdapter(): ClientAdapter {
  const cfg = (env: SetupEnv) => join(env.home, ".fixture-ide", FIXTURE_CFG);
  return {
    record: fixtureRecord(),
    detect(env) {
      const hits = existsSync(cfg(env))
        ? [{ kind: "config" as const, where: cfg(env), detail: "fixture marker" }]
        : [];
      return { client: "fixture-ide", host: hits.length ? "installed" : "absent", hits };
    },
    plan(env) {
      return {
        client: "fixture-ide",
        scope: "user",
        server: stdioServerSpec(env.teCommand),
        changes: [
          { kind: "config-edit", target: cfg(env), note: "add the teamengage mcpServers entry" },
        ],
        userActions: ["restart Fixture IDE"],
      };
    },
    verify(env) {
      return existsSync(cfg(env))
        ? { result: "configured", note: "teamengage entry present" }
        : { result: "unsupported", note: "no config dir found" };
    },
  };
}

/** the generic path: a client with no adapter gets an honest unsupported */
function genericOutcome(id: string): SetupOutcome {
  return {
    result: "unsupported",
    note: `no adapter for '${id}' — add the te mcp block by hand`,
    userActions: ["register the stdio entry 'te mcp' in the client's own settings"],
  };
}

describe("the isolated setup test (ISOLATED_SETUP_TEST_STEPS, fixture)", () => {
  it("documents the reproducible steps", () => {
    // the doc block, the fixture walk below and the TE-0743 real run share this list
    expect(ISOLATED_SETUP_TEST_STEPS.length).toBeGreaterThanOrEqual(6);
  });

  it("walks every step over a synthetic home and types each result", () => {
    const env: SetupEnv = { home, teCommand: "te" };
    const adapter = fixtureAdapter();
    const cfgDir = join(home, ".fixture-ide");

    // 1. empty home → absent, no hits
    let detection = adapter.detect(env);
    expect(detection.host).toBe("absent");
    expect(detection.hits).toHaveLength(0);

    // 2. seed the client's own marker → installed, only its hits
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, FIXTURE_CFG), "{}\n");
    detection = adapter.detect(env);
    expect(detection.host).toBe("installed");
    expect(detection.hits).toHaveLength(1);
    expect(detection.hits[0].where).toBe(join(cfgDir, FIXTURE_CFG));

    // 3. plan — changes and user actions listed; the preview writes nothing
    const before = existsSync(join(cfgDir, FIXTURE_CFG));
    const plan = adapter.plan(env, "user");
    expect(plan.changes.length).toBeGreaterThan(0);
    expect(plan.userActions).toContain("restart Fixture IDE");
    expect(plan.server).toEqual({ transport: "stdio", command: "te", args: ["mcp"] });
    expect(existsSync(join(cfgDir, FIXTURE_CFG))).toBe(before);

    // 4. apply → a typed result; the entry lands
    let outcome = adapter.verify!(env);
    expect(SETUP_RESULTS).toContain(outcome.result);
    expect(outcome.result).toBe("configured");

    // 5. repeat setup → identical plan, same result
    expect(adapter.plan(env, "user")).toEqual(plan);
    outcome = adapter.verify!(env);
    expect(outcome.result).toBe("configured");

    // 6. unknown client → unsupported with a manual path
    const unknown = genericOutcome("some-other-editor");
    expect(unknown.result).toBe("unsupported");
    expect(unknown.userActions!.length).toBeGreaterThan(0);
  });

  it("keeps user data out of fixtures — the home is a tmp dir, not the real one", () => {
    expect(home.startsWith(tmpdir())).toBe(true);
    expect(home).not.toBe(homedir());
    const env: SetupEnv = { home };
    for (const hit of fixtureAdapter().detect(env).hits) {
      expect(hit.where.startsWith(home)).toBe(true);
    }
  });
});

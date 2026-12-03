import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../clock/clock.js";
import { ObservedStore, type ObservedValue } from "../observed/observed.js";
import type { Pack } from "../pack/load.js";
import { Job } from "./job.js";
import type { Machine } from "./machine.js";
import {
  dueProbes,
  loadProbeObservations,
  loadReachProbesObserved,
  probeHistoryObserved,
  probeStats,
  reachEdgeKey,
  saveProbeObserved,
  saveReachProbesObserved,
  reachProbeEvidence,
  type ProbeResult,
  type ReachProbeResult,
} from "./probe.js";
import { observeProbeResult } from "./version.js";
import { deployedForMachine } from "./deployed.js";
import type { TargetConfig } from "../model/workspace.js";

/**
 * TE-0477 parity fixture: the probe/reach/installed-version slice of the
 * ops pack, with small history bounds so the bounded-series tests stay
 * short. ObservedStore enforces these declarations; it does not need the
 * rest of the pack.
 */
const OPS_OBSERVED_PACK = {
  name: "ops",
  observed: {
    probe: { max_age_field: "probe_every", local: true, history: { keep: 5 } },
  },
  relations: [
    {
      id: "installed_on",
      field: "apps",
      resolve: { member: "name" },
      instance_fields: {
        name: { kind: "string" },
        version: { kind: "string", observed: { max_age: "30d", history: { keep: 5 } } },
      },
    },
    {
      id: "reaches",
      field: "reach",
      resolve: { member: "to" },
      instance_fields: {
        state: { kind: "object", observed: { max_age: "24h", local: true, history: { keep: 5 } } },
      },
    },
  ],
} as unknown as Pack;

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "te-ops-observed-"));
  const plansDir = join(home, "plans");
  mkdirSync(plansDir, { recursive: true });
  const clock = new FakeClock("2026-11-29T12:00:00.000Z");
  const store = new ObservedStore({ pack: OPS_OBSERVED_PACK, workspace: "ws", plansDir, home, clock });
  return { home, plansDir, clock, store };
}

function probeResult(target: string, version: string | undefined, ok = true, ts = "2026-11-29T12:00:00.000Z"): ProbeResult {
  return {
    target,
    by: "watch",
    machine: "runner",
    ts,
    ok,
    timeout: false,
    exit_code: ok ? 0 : 1,
    version,
    output: version === undefined ? "probe failed\n" : `noise\n${version}\n`,
  };
}

describe("target probes as local observed state (TE-0477)", () => {
  it("stores value, time, source, provenance and output tail locally — never in the plans repo", () => {
    const { home, plansDir, clock, store } = fixture();
    try {
      const result = probeResult("stage", "v1.2.3");
      const obs = saveProbeObserved(store, result);
      expect(obs.value).toEqual(result);
      expect(obs.observed_at).toBe(result.ts);
      expect(obs.source).toBe("probe:stage");
      expect(store.dirFor("probe")).toBe(join(home, ".teamengage", "observed", "ws", "probe"));
      expect(existsSync(join(plansDir, "observed", "probe"))).toBe(false);
      const raw = JSON.parse(readFileSync(join(store.dirFor("probe"), "stage.json"), "utf8"));
      expect(raw.freshness).toBeUndefined();
      expect(raw.value.by).toBe("watch");
      expect(raw.value.machine).toBe("runner");
      expect(raw.value.output).toBe(result.output);

      const node = { probe_every: "1h" };
      expect(store.freshnessOf("probe", "stage", clock.now(), node).freshness).toBe("fresh");
      clock.advance(3_600_001);
      expect(store.freshnessOf("probe", "stage", clock.now(), node).freshness).toBe("stale");
      expect(store.freshnessOf("probe", "stage", clock.now(), {}).freshness).toBe("unknown");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the bounded series uptime, state flips and version changes read", () => {
    const { home, store } = fixture();
    try {
      for (let i = 1; i <= 6; i++) {
        saveProbeObserved(
          store,
          probeResult("stage", `v${i}`, i !== 3, `2026-11-29T12:0${i}:00.000Z`),
        );
      }
      const history = probeHistoryObserved(store, "stage");
      expect(history.map((r) => r.version)).toEqual(["v2", "v3", "v4", "v5", "v6"]);
      const stats = probeStats(history);
      expect(stats.ok_ratio).toBe(4 / 5);
      expect(stats.last_state_change).toBe("2026-11-29T12:03:00.000Z");
      expect(stats.last_version_change).toBe("2026-11-29T12:06:00.000Z");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("dueProbes reads target probe_every and observed freshness", () => {
    const { home, store } = fixture();
    try {
      const now = Date.parse("2026-11-29T13:00:00.000Z");
      saveProbeObserved(store, probeResult("fresh", "v1", true, "2026-11-29T12:30:00.000Z"));
      saveProbeObserved(store, probeResult("stale", "v1", true, "2026-11-29T10:30:00.000Z"));
      const targets = {
        fresh: { probe: "x", probe_every: "1h" },
        stale: { probe: "x", probe_every: "1h" },
        missing: { probe: "x", probe_every: "1h" },
        manual: { probe: "x" },
        nocommand: { probe_every: "1h" },
        bad: { probe: "x", probe_every: "soon" },
      };
      expect(dueProbes(targets, loadProbeObservations(store), now)).toEqual(["missing", "stale"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("one probe writes the target and installed-version observations (TE-0477)", () => {
  const machines = new Map<string, Pick<Machine, "id" | "apps">>([
    ["cloud", { id: "cloud", apps: [{ name: "de_auth_rust" }] }],
  ]);

  it("an ok App-target probe writes both facts; no App or a failed probe writes no version edge", () => {
    const { home, store } = fixture();
    try {
      const ok = probeResult("cloud-auth", "rust 6.0.2");
      expect(
        observeProbeResult(
          store,
          machines,
          { id: "cloud-auth", machine: "cloud", app: "de_auth_rust" },
          ok,
        ),
      ).toEqual({ probe: true, installed_version: true });
      expect(store.get("probe", "cloud-auth")?.value).toEqual(ok);
      expect(store.getEdge("installed_on", "version", "de_auth_rust", "cloud")?.value).toBe("rust 6.0.2");

      const noApp = probeResult("pipeline", "release 1");
      expect(
        observeProbeResult(store, machines, { id: "pipeline", machine: "cloud" }, noApp),
      ).toEqual({ probe: true, installed_version: false });
      expect(store.get("probe", "pipeline")?.value).toEqual(noApp);

      const failed = probeResult("cloud-auth-fail", undefined, false);
      expect(
        observeProbeResult(
          store,
          machines,
          { id: "cloud-auth-fail", machine: "cloud", app: "de_auth_rust" },
          failed,
        ),
      ).toEqual({ probe: true, installed_version: false });
      expect(store.get("probe", "cloud-auth-fail")?.value).toEqual(failed);
      expect(store.getEdge("installed_on", "version", "de_auth_rust", "cloud")?.value).toBe("rust 6.0.2");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("reach probes as observed edge state (TE-0477)", () => {
  const reach = (env: string, status: ReachProbeResult["status"], ts = "2026-11-29T12:00:00.000Z"): ReachProbeResult => ({
    env,
    from: "lap",
    to: "box",
    via: "ssh",
    by: "human",
    ts,
    status,
    reason: status === "ok" ? undefined : status,
    output: status === "ok" ? "" : "ssh failed\n",
  });

  it("stores the same fields on the env>from>to>via edge, machine-local with freshness", () => {
    const { home, plansDir, clock, store } = fixture();
    try {
      saveReachProbesObserved(store, [reach("work", "ok"), reach("prod", "not_expected")]);
      const loaded = loadReachProbesObserved(store, "work");
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({ env: "work", status: "ok", by: "human", output: "" });
      const key = reachEdgeKey(loaded[0]);
      expect(key).toBe("work>lap>box>ssh");
      expect(store.getEdge("reaches", "state", key)?.observed_at).toBe("2026-11-29T12:00:00.000Z");
      expect(store.edgeDirFor("reaches", "state")).toBe(
        join(home, ".teamengage", "observed", "ws", "edges", "reaches.state"),
      );
      expect(existsSync(join(plansDir, "observed", "edges"))).toBe(false);
      expect(store.freshnessOfEdge("reaches", "state", key).freshness).toBe("fresh");
      clock.advance(24 * 3_600_000 + 1);
      expect(store.freshnessOfEdge("reaches", "state", key).freshness).toBe("stale");
      expect(loadReachProbesObserved(store, "prod")[0]?.status).toBe("not_expected");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a newer probe for the same edge replaces the latest value", () => {
    const { home, store } = fixture();
    try {
      saveReachProbesObserved(store, [reach("work", "ok")]);
      saveReachProbesObserved(store, [reach("work", "fail", "2026-11-29T12:05:00.000Z")]);
      const loaded = loadReachProbesObserved(store, "work");
      expect(loaded).toHaveLength(1);
      expect(loaded[0].status).toBe("fail");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reachProbeEvidence returns the observed result with kernel freshness", () => {
    const { home, store } = fixture();
    try {
      saveReachProbesObserved(store, [reach("work", "fail")]);
      const key = "work>lap>box>ssh";
      const fresh = reachProbeEvidence(store, "work", Date.parse("2026-11-29T12:30:00.000Z"));
      expect(fresh[key]?.result.status).toBe("fail");
      expect(fresh[key]?.freshness).toBe("fresh");
      const stale = reachProbeEvidence(store, "work", Date.parse("2026-11-30T12:00:01.000Z"));
      expect(stale[key]?.freshness).toBe("stale");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("running-now reads observed probe freshness (TE-0477)", () => {
  const machine = { id: "cloud", apps: [{ name: "de_web_server" }] };
  const targets: Record<string, TargetConfig> = {
    web: { machine: "cloud", app: "de_web_server", probe: "x", probe_every: "1h" },
  };
  const job = Job.parse({
    id: "runner-0001",
    machine: "runner",
    playbook: "deploy",
    playbook_sha256: "x",
    target: "web",
    status: "succeeded",
    version: "v1",
    started: { ts: "2026-01-01T00:00:00.000Z", by: "human" },
    steps: [],
  });
  const result = probeResult("web", "v2", true, "2026-01-02T00:00:00.000Z");
  const sighting: ObservedValue<ProbeResult> = { value: result, observed_at: result.ts, source: "probe:web" };

  it("a fresh observation can prove drift; a stale one stays visible but cannot", () => {
    const fresh = deployedForMachine(
      machine,
      targets,
      [job],
      { web: sighting },
      undefined,
      { now: Date.parse("2026-01-02T00:30:00.000Z") },
    )[0];
    expect(fresh.state).toBe("drift");
    expect(fresh.targets[0].probe?.freshness).toBe("fresh");

    const stale = deployedForMachine(
      machine,
      targets,
      [job],
      { web: sighting },
      undefined,
      { now: Date.parse("2026-01-02T02:00:01.000Z") },
    )[0];
    expect(stale.targets[0].probe?.freshness).toBe("stale");
    expect(stale.targets[0].probe?.stale).toBe(true);
    expect(stale.targets[0].drift).toBe(false);
    expect(stale.state).toBe("deployed");

    const staleWithoutJob = deployedForMachine(
      machine,
      targets,
      [],
      { web: sighting },
      undefined,
      { now: Date.parse("2026-01-02T02:00:01.000Z") },
    )[0];
    expect(staleWithoutJob.state).toBe("unknown");
  });

  it("a fresh failed reach observation makes the target not_reachable; a stale one does not", () => {
    const airgap = { id: "airgap", apps: [{ name: "de_web_server" }] };
    const airTargets: Record<string, TargetConfig> = {
      air: { machine: "airgap", app: "de_web_server", probe: "x" },
    };
    const env = { id: "home", network: [], machines: [], reach: [{ from: "lap", to: "airgap", via: "ssh" }] } as never;
    const result: ReachProbeResult = {
      env: "home",
      from: "lap",
      to: "airgap",
      via: "ssh",
      by: "human",
      ts: "2026-01-02T00:00:00.000Z",
      status: "fail",
      reason: "timeout",
      output: "",
    };
    const probes = {
      "home>lap>airgap>ssh": { result, freshness: "fresh" as const },
    };
    const blocked = deployedForMachine(airgap, airTargets, [], { air: probeResult("air", "v1") }, { runner: "lap", env, probes })[0];
    expect(blocked.state).toBe("not_reachable");
    expect(blocked.targets[0].not_reachable).toBe("home");

    const staleProbes = {
      "home>lap>airgap>ssh": { result, freshness: "stale" as const },
    };
    const live = deployedForMachine(airgap, airTargets, [], { air: probeResult("air", "v1") }, { runner: "lap", env, probes: staleProbes })[0];
    expect(live.state).toBe("deployed");
    expect(live.targets[0].not_reachable).toBeUndefined();
  });
});

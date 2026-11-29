import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../clock/clock.js";
import { ObservedStore } from "../observed/observed.js";
import type { Pack } from "../pack/load.js";
import type { Machine } from "./machine.js";
import type { ProbeResult } from "./probe.js";
import { observeInstalledVersion } from "./version.js";

/**
 * The ops pack's installed_on slice — the relation, its member resolve
 * and the observed version field as src/packs/ops/pack.yaml declares
 * them (max_age cut to hours so the stale test moves a FakeClock).
 */
const OPS_PACK = {
  name: "ops",
  relations: [
    {
      id: "installed_on",
      field: "apps",
      resolve: { member: "name" },
      instance_fields: {
        name: { kind: "string" },
        version: { kind: "string", observed: { max_age: "24h" } },
      },
    },
  ],
} as unknown as Pack;

const machine = (id: string, names: string[]): Pick<Machine, "id" | "apps"> => ({
  id,
  apps: names.map((name) => ({ name })),
});

const probe = (version: string | undefined, ok = true): ProbeResult => ({
  target: "cloud-auth-prod",
  by: "watch",
  ts: "2026-11-29T12:00:00.000Z",
  ok,
  timeout: false,
  exit_code: ok ? 0 : 1,
  version,
  output: version !== undefined ? `${version}\n` : "",
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "te-ver-"));
  const plansDir = join(home, "plans");
  const clock = new FakeClock("2026-11-29T12:00:00.000Z");
  const store = new ObservedStore({ pack: OPS_PACK, workspace: "ws", plansDir, home, clock });
  const machines = new Map([["cloud", machine("cloud", ["de_auth_rust"])]]);
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  return { home, plansDir, clock, store, machines, lines, log };
}

describe("installed_on version sighting (TE-0331)", () => {
  it("an ok probe writes the version on the matching edge, stamped with the probe time", () => {
    const { home, store, machines, lines, log } = fixture();
    try {
      const result = probe("rust 6.0.2");
      const wrote = observeInstalledVersion(
        store,
        machines,
        { id: "cloud-auth-prod", machine: "cloud", app: "de_auth_rust" },
        result,
        log,
      );
      expect(wrote).toBe(true);
      expect(lines).toEqual([]);
      // the edge key is the apps[] member name; the writer is the machine node id
      const obs = store.getEdge("installed_on", "version", "de_auth_rust", "cloud");
      expect(obs?.value).toBe("rust 6.0.2");
      expect(obs?.observed_at).toBe("2026-11-29T12:00:00.000Z");
      expect(obs?.source).toBe("probe:cloud-auth-prod");
      expect(store.freshnessOfEdge("installed_on", "version", "de_auth_rust", "cloud").freshness).toBe("fresh");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("the version is stale once max_age passes with no new probe", () => {
    const { home, store, clock, machines, log } = fixture();
    try {
      observeInstalledVersion(
        store,
        machines,
        { id: "cloud-auth-prod", machine: "cloud", app: "de_auth_rust" },
        probe("rust 6.0.2"),
        log,
      );
      clock.advance(23 * 3600_000);
      expect(store.freshnessOfEdge("installed_on", "version", "de_auth_rust", "cloud").freshness).toBe("fresh");
      clock.advance(2 * 3600_000); // 25h past the probe — over the 24h max_age
      const f = store.freshnessOfEdge("installed_on", "version", "de_auth_rust", "cloud");
      expect(f.freshness).toBe("stale");
      // a new probe run refreshes the same edge — value and time both move
      clock.set("2026-11-30T14:00:00.000Z");
      observeInstalledVersion(
        store,
        machines,
        { id: "cloud-auth-prod", machine: "cloud", app: "de_auth_rust" },
        { ...probe("rust 6.0.3"), ts: "2026-11-30T14:00:00.000Z" },
        log,
      );
      const obs = store.getEdge("installed_on", "version", "de_auth_rust", "cloud");
      expect(obs?.value).toBe("rust 6.0.3");
      expect(store.freshnessOfEdge("installed_on", "version", "de_auth_rust", "cloud").freshness).toBe("fresh");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a probe with no App match changes nothing and logs one line", () => {
    const { home, store, machines, lines, log } = fixture();
    try {
      const wrote = observeInstalledVersion(
        store,
        machines,
        { id: "cloud-web-prod", machine: "cloud", app: "de_web_server" },
        probe("node 22.1.0"),
        log,
      );
      expect(wrote).toBe(false);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("de_web_server");
      expect(store.listEdge("installed_on", "version").size).toBe(0);
      // a target naming a machine with no doc is the same no-match
      const wrote2 = observeInstalledVersion(
        store,
        machines,
        { id: "nowhere", machine: "ghost", app: "de_auth_rust" },
        probe("rust 6.0.2"),
        log,
      );
      expect(wrote2).toBe(false);
      expect(lines.length).toBe(2);
      expect(store.listEdge("installed_on", "version").size).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a pipeline target with no app field skips silently — no edge intent", () => {
    const { home, store, machines, lines, log } = fixture();
    try {
      const wrote = observeInstalledVersion(
        store,
        machines,
        { id: "rpi5-build", machine: "rpi5" },
        probe("release 2026-11-29"),
        log,
      );
      expect(wrote).toBe(false);
      expect(lines).toEqual([]);
      expect(store.listEdge("installed_on", "version").size).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a failed probe writes nothing — its last line is noise, not a sighting", () => {
    const { home, store, machines, log } = fixture();
    try {
      const wrote = observeInstalledVersion(
        store,
        machines,
        { id: "cloud-auth-prod", machine: "cloud", app: "de_auth_rust" },
        probe("ssh: connect timeout", false),
        log,
      );
      expect(wrote).toBe(false);
      expect(store.listEdge("installed_on", "version").size).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

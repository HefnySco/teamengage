import { describe, it, expect, beforeAll } from "vitest";
import { h, render } from "preact";
import { FakeDocument, FakeElement } from "./fake-dom.js";
import {
  MACHINE_FIELD_SCOPE,
  SrcFileLink,
  SrcMark,
  machineFieldScope,
  machineHasOverlay,
  machineMergeInfo,
} from "../web/kit/machine-source.js";

// TE-0672 / D-0058 — the web-only source marks: the spec partition decides
// each field's side, a registered superglobal workspace turns the marks
// on, and a machine with empty overlay fields is the no-overlay case the
// Machines view hints at.

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

const MERGE = {
  sg: { name: "superglobal", root: "/home/u/.teamengage/superglobal" },
  ws: { name: "proj-a", root: "/home/u/proj-a" },
};

describe("machineMergeInfo — when the marks apply", () => {
  it("is null without a registered superglobal workspace", () => {
    expect(machineMergeInfo(undefined, { name: "p", root: "/p" })).toBeNull();
    expect(machineMergeInfo({ workspaces: [] }, { name: "p", root: "/p" })).toBeNull();
    expect(machineMergeInfo({ superglobal: { name: "sg" } }, { name: "p", root: "/p" })).toBeNull();
  });

  it("carries both roots, trailing slashes stripped", () => {
    const info = machineMergeInfo(
      { superglobal: { name: "superglobal", root: "/sg/root/" } },
      { name: "proj-a", root: "/ws/root/" },
    );
    expect(info).toEqual({
      sg: { name: "superglobal", root: "/sg/root" },
      ws: { name: "proj-a", root: "/ws/root" },
    });
  });
});

describe("machineHasOverlay — the no-overlay detection", () => {
  it("is false for a base-only machine (empty overlay fields)", () => {
    expect(machineHasOverlay({ id: "rpi5", host: "rpi5.local", tier: "prod" })).toBe(false);
    expect(machineHasOverlay({ apps: [], folders: [], databases: [], edges: [] })).toBe(false);
    expect(machineHasOverlay(undefined)).toBe(false);
    expect(machineHasOverlay(null)).toBe(false);
  });

  it("is true when any overlay-owned field carries content", () => {
    expect(machineHasOverlay({ apps: [{ name: "api" }] })).toBe(true);
    expect(machineHasOverlay({ folders: [{ path: "/data" }] })).toBe(true);
    expect(machineHasOverlay({ databases: [{ path: "pg" }] })).toBe(true);
    expect(machineHasOverlay({ edges: [{ kind: "deploy", to: "rpi5/api" }] })).toBe(true);
    // a non-deploy edge is a superglobal edge — it does not prove an overlay
    expect(machineHasOverlay({ edges: [{ kind: "talks_to", to: "cloud" }] })).toBe(false);
  });
});

describe("MACHINE_FIELD_SCOPE — the spec partition", () => {
  it("assigns every declared field a known scope", () => {
    for (const scope of Object.values(MACHINE_FIELD_SCOPE)) {
      expect(["superglobal", "workspace", "merged"]).toContain(scope);
    }
  });

  it("matches GLOBAL-WORKSPACE 3a: identity to the base, project facts to the overlay", () => {
    for (const f of ["id", "title", "host", "hostnames", "ip", "mount", "ssh", "kind", "sys", "hardware", "listeners", "handled_by", "runner"]) {
      expect(machineFieldScope(f)).toBe("superglobal");
    }
    for (const f of ["apps", "folders", "databases"]) {
      expect(machineFieldScope(f)).toBe("workspace");
    }
    // tier/roles/rules ride as base defaults the overlay may override
    for (const f of ["tier", "roles", "rules"]) {
      expect(machineFieldScope(f)).toBe("merged");
    }
    // an undeclared field is conservatively "either side"
    expect(machineFieldScope("something_new")).toBe("merged");
  });
});

describe("SrcMark / SrcFileLink — the rendered marks", () => {
  let host: FakeElement;
  beforeAll(() => {
    host = new FakeElement("div", doc);
  });

  it("renders nothing without merge info", () => {
    render(h(SrcMark as never, { scope: "superglobal", info: null }) as never, host as never);
    expect(host.childNodes.length).toBe(0);
  });

  it("labels each scope and points the title at the owning root", () => {
    render(h(SrcMark as never, { scope: "superglobal", info: MERGE }) as never, host as never);
    const sg = host.childNodes[0] as FakeElement;
    expect(sg.getAttribute("class")).toContain("ops-src-superglobal");
    expect(sg.getAttribute("title")).toContain(MERGE.sg.root);
    expect(sg.textContent).toContain("SGL");

    render(h(SrcMark as never, { scope: "workspace", info: MERGE }) as never, host as never);
    const ws = host.childNodes[0] as FakeElement;
    expect(ws.getAttribute("class")).toContain("ops-src-workspace");
    expect(ws.getAttribute("title")).toContain(MERGE.ws.root);
    expect(ws.textContent).toContain("proj-a");

    render(h(SrcMark as never, { scope: "merged", info: MERGE }) as never, host as never);
    const mg = host.childNodes[0] as FakeElement;
    expect(mg.getAttribute("class")).toContain("ops-src-merged");
    expect(mg.textContent).toContain("SGL+proj-a");
  });

  it("SrcFileLink hrefs file:// under the given root", () => {
    render(
      h(SrcFileLink as never, { root: MERGE.sg.root, rel: "machines/rpi5.machine.md" }) as never,
      host as never,
    );
    const a = host.childNodes[0] as FakeElement;
    expect(a.getAttribute("href")).toBe(`file://${MERGE.sg.root}/machines/rpi5.machine.md`);
    expect(a.textContent).toBe("machines/rpi5.machine.md");
  });
});

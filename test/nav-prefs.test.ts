import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/nav-prefs.js is a plain ES module (no types) — vitest imports it as-is
import { firstView, navPrefKey, readNavPref, readViewPref, taskWorkspacePack, writeNavPref, writeViewPref } from "../web/nav-prefs.js";

const here = dirname(fileURLToPath(import.meta.url));

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
}

describe("top-nav workspace preferences", () => {
  it("the storage key carries the encoded workspace name", () => {
    expect(navPrefKey("order", "alpha")).toBe("te.nav.order.alpha");
    expect(navPrefKey("hidden", "alpha lab")).toBe("te.nav.hidden.alpha%20lab");
    expect(navPrefKey("order", "alpha")).not.toBe(navPrefKey("order", "beta"));
  });

  it("order and hidden sets stay independent between workspaces", () => {
    const storage = new MemoryStorage();
    expect(writeNavPref("order", "one", ["inbox", "ops", "board"], storage)).toBe(true);
    expect(writeNavPref("order", "two", ["board", "inbox", "ops"], storage)).toBe(true);
    expect(writeNavPref("hidden", "one", ["ops"], storage)).toBe(true);
    expect(writeNavPref("hidden", "two", ["board"], storage)).toBe(true);

    expect(readNavPref("order", "one", storage)).toEqual(["inbox", "ops", "board"]);
    expect(readNavPref("order", "two", storage)).toEqual(["board", "inbox", "ops"]);
    expect(readNavPref("hidden", "one", storage)).toEqual(["ops"]);
    expect(readNavPref("hidden", "two", storage)).toEqual(["board"]);
  });

  it("a legacy global value seeds each workspace, then workspace writes diverge", () => {
    const storage = new MemoryStorage();
    storage.setItem("te.nav.order", JSON.stringify(["inbox", "team", "ops"]));

    expect(readNavPref("order", "one", storage)).toEqual(["inbox", "team", "ops"]);
    expect(storage.getItem("te.nav.order.one")).toBe(JSON.stringify(["inbox", "team", "ops"]));

    writeNavPref("order", "one", ["team", "inbox", "ops"], storage);
    expect(readNavPref("order", "one", storage)).toEqual(["team", "inbox", "ops"]);
    // the legacy value stays as the seed for a workspace first opened later
    expect(readNavPref("order", "two", storage)).toEqual(["inbox", "team", "ops"]);
  });

  it("a scoped value wins over the legacy value; bad JSON and non-arrays do not apply", () => {
    const storage = new MemoryStorage();
    storage.setItem("te.nav.hidden", JSON.stringify(["legacy"]));
    storage.setItem("te.nav.hidden.scoped", JSON.stringify(["scoped"]));
    expect(readNavPref("hidden", "scoped", storage)).toEqual(["scoped"]);

    storage.setItem("te.nav.hidden.bad", "not json");
    expect(readNavPref("hidden", "bad", storage)).toBeNull();
    storage.setItem("te.nav.order.object", JSON.stringify({ ops: true }));
    expect(readNavPref("order", "object", storage)).toBeNull();
  });

  it("app.js reads and writes nav preferences only through the workspace-scoped helper", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain('readNavPref');
    expect(app).toContain('writeNavPref');
    expect(app).toContain('readNavPref("hidden", getWorkspace())');
    expect(app).toContain('readNavPref("order", getWorkspace())');
    expect(app).toContain('writeNavPref("order", getWorkspace(), order)');
    expect(app).not.toContain('localStorage.getItem("te.nav.order")');
    expect(app).not.toContain('localStorage.getItem("te.nav.hidden")');
    expect(app).not.toContain('localStorage.setItem("te.nav.order"');
    expect(app).not.toContain('localStorage.setItem("te.nav.hidden"');
  });
});

describe("the first view (TE-0720)", () => {
  it("stores the saved view as a workspace-scoped scalar", () => {
    const storage = new MemoryStorage();
    expect(writeViewPref("alpha lab", "board", storage)).toBe(true);
    expect(storage.getItem("te.nav.view.alpha%20lab")).toBe(JSON.stringify("board"));
    expect(readViewPref("alpha lab", storage)).toBe("board");
    expect(readViewPref("beta", storage)).toBeNull();
  });

  it("a legacy saved view seeds a workspace once, then the workspace diverges", () => {
    const storage = new MemoryStorage();
    storage.setItem("te.nav.view", JSON.stringify("advice"));
    expect(readViewPref("one", storage)).toBe("advice");
    expect(storage.getItem("te.nav.view.one")).toBe(JSON.stringify("advice"));
    writeViewPref("one", "team", storage);
    expect(readViewPref("one", storage)).toBe("team");
    expect(readViewPref("two", storage)).toBe("advice");
  });

  it("a new task workspace starts on Needs you when nothing else applies", () => {
    expect(firstView({ taskWorkspace: true })).toEqual({ view: "inbox", reason: "task_workspace" });
    expect(firstView({ taskWorkspace: false }).view).toBe("inbox");
  });

  it("a saved view wins over the new-workspace default and the pack start", () => {
    expect(firstView({ saved: "board", packStart: "focus", taskWorkspace: true })).toEqual({
      view: "board",
      reason: "saved",
    });
  });

  it("a deep link wins over the saved view and is preserved whole", () => {
    expect(firstView({ link: "#/item/BY-0042?x=1", saved: "board", packStart: "focus" })).toEqual({
      view: "item/BY-0042",
      reason: "link",
    });
  });

  it("a non-task pack start page wins only after link and saved view", () => {
    expect(firstView({ packStart: "focus", taskWorkspace: false })).toEqual({ view: "focus", reason: "pack" });
    expect(firstView({ link: "v/ledger", saved: "board", packStart: "focus", taskWorkspace: false }).view).toBe(
      "v/ledger",
    );
  });

  it("detects task workspaces from pack claimability rather than a hardcoded type", () => {
    expect(taskWorkspacePack({ types: [{ id: "conversation", claimable: false }] })).toBe(false);
    expect(taskWorkspacePack({ types: [{ id: "work-order", claimable: true }] })).toBe(true);
  });

  it("app.js wires the start resolver, the saved view writer, and the Needs-you label", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain("firstView({");
    expect(app).toContain("writeViewPref(getWorkspace(), view)");
    expect(app).toContain("readViewPref(getWorkspace())");
    expect(app).toContain('packStart: focusPack() ? "focus" : null');
    expect(app).toContain('taskWorkspace() ? tk("needsYou") : tk("inbox")');
    expect(app).toContain("if (!linkedRoute()) return;");
  });
});

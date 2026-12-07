import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MANDATE_POWERS, MANDATE_NEVER_POWERS } from "../src/core/mandate/mandate.js";

// TE-0636 — the 'act as me' mandate controls on the your-desk panel.
// web/app.js renders at module load, so like the other app.js features
// this suite asserts on its source: the desk mounts MandateDesk wired to
// the dispatch filter and the inbox's steward decisions, the form offers
// exactly the grantable powers (never drop/delete/rollback/push), the
// scope field starts at the dispatch filter, submit proposes then
// confirms through the human's dialog click, the live rows carry
// pause/resume and end, and the desk shows the newest three steward
// decisions.

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");
const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
const i18n = readFileSync(join(here, "../web/i18n.js"), "utf8");

const deskStart = app.indexOf("const MANDATE_POWERS_UI");
const deskEnd = app.indexOf("// the human's desk:", deskStart);
const desk = app.slice(deskStart, deskEnd);

describe("mandate desk (TE-0636)", () => {
  it("sits on the your-desk panel, wired to the dispatch filter and steward decisions", () => {
    expect(deskStart).toBeGreaterThan(-1);
    expect(deskEnd).toBeGreaterThan(deskStart);
    const youStart = app.indexOf("const YourDesk");
    const you = app.slice(youStart, app.indexOf("// TE-0229", youStart));
    expect(you).toContain("<${MandateDesk}");
    expect(you).toContain("filter=${filter}");
    expect(you).toContain("steward=${steward}");
    // OpsFloor hands the desk the live dispatch filter and the inbox's
    // steward decisions — the same sources the rest of the floor reads
    const floor = app.slice(app.indexOf("const OpsFloor"), app.indexOf("// ---- dispatch filter editor"));
    expect(floor).toContain('filter=${dispatch?.filter ?? ""}');
    expect(floor).toContain("steward=${inbox?.steward_decisions ?? []}");
  });

  it("offers exactly the grantable powers — never drop, delete, rollback or push", () => {
    const listMatch = /MANDATE_POWERS_UI = \[([^\]]+)\]/.exec(desk);
    expect(listMatch).not.toBeNull();
    const uiPowers = [...listMatch![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(uiPowers).toEqual([...MANDATE_POWERS]);
    for (const never of MANDATE_NEVER_POWERS) {
      expect(uiPowers).not.toContain(never);
      expect(desk).not.toContain(`"${never}"`);
    }
    // defaults: answer and approve checked, accept off
    expect(desk).toContain('MANDATE_POWERS_DEFAULT = ["answer", "approve"]');
  });

  it("defaults the scope field to the current dispatch filter", () => {
    expect(desk).toContain("setScope(filter ?? \"\")");
    expect(desk).toContain("const [scope, setScope] = useState");
  });

  it("submits POST /api/mandates then confirms through the human's dialog", () => {
    expect(desk).toContain('post("/api/mandates", body)');
    expect(desk).toContain("confirmDialog(");
    expect(desk).toContain("mandate.powers.join");
    expect(desk).toContain('post(`/api/mandates/${mandate.id}/confirm`, {})');
    // max runs lands on the mandate budget
    expect(desk).toContain("body.budget = { max_runs: runs }");
  });

  it("shows live mandates with pause, resume and end levers", () => {
    expect(desk).toContain('m.state === "active" || m.state === "paused"');
    expect(desk).toContain('lever(m, "pause")');
    expect(desk).toContain('lever(m, "resume")');
    expect(desk).toContain("endMandate");
    expect(desk).toContain('lever(m, "end"');
    expect(desk).toContain("/api/mandates");
    // runs used against the max_runs cap
    expect(desk).toContain("m.budget?.max_runs");
    expect(desk).toContain("m.runs");
  });

  it("shows the newest three steward decisions under the desk", () => {
    expect(desk).toContain(".slice(0, 3)");
    expect(desk).toContain("steward ?? []");
  });

  it("has styles for the form, rows and decisions", () => {
    for (const cls of [".of-mand", ".of-mform", ".of-mpows", ".of-mrow", ".of-mdec"]) {
      expect(css).toContain(cls);
    }
  });

  it("adds the new labels to UI_STRINGS", () => {
    for (const key of [
      "actAsMe",
      "actAsMeHint",
      "mandateRequest",
      "mandateScope",
      "mandatePowers",
      "mandateMaxRuns",
      "mandateProposeConfirm",
      "mandateNeedsFields",
      "mandateLive",
      "mandateRuns",
    ]) {
      expect(i18n).toContain(`${key}:`);
    }
  });
});

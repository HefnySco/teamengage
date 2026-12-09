import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MANDATE_POWERS, MANDATE_NEVER_POWERS } from "../src/core/mandate/mandate.js";

// TE-0636 — the 'act as me' mandate controls on the your-desk panel.
// TE-0638 grew it: the steward gate (no run.steward → the button stays off
// with the fix line, a live row reads 'no steward — idle'), the scope field
// is the dispatch filter's own FilterEditor seeded from the current filter,
// the form sends escalate/budget.max_hours/stop.no_progress, and the live
// rows show powers, escalate and hours left.
// web/app.js renders at module load, so like the other app.js features
// this suite asserts on its source: the desk mounts MandateDesk wired to
// the dispatch filter, run.steward and the inbox's steward decisions, the
// form offers exactly the grantable powers (never drop/delete/rollback/
// push), submit proposes then confirms through the human's dialog click,
// the live rows carry pause/resume and end, and the desk shows the newest
// three steward decisions.

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");
const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
const i18n = readFileSync(join(here, "../web/i18n.js"), "utf8");
const dispatchSrc = readFileSync(join(here, "../src/daemon/dispatch/dispatch.ts"), "utf8");
const kitIndex = readFileSync(join(here, "../web/kit/index.js"), "utf8");
const kitFilter = readFileSync(join(here, "../web/kit/filter.js"), "utf8");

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

  it("adds the mandate labels to UI_STRINGS", () => {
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

describe("mandate desk — TE-0638 hardening", () => {
  it("gates the button on run.steward and shows the fix line when unset", () => {
    // the dispatch status carries run.steward; OpsFloor passes it down
    expect(dispatchSrc).toContain("steward: resolved.steward ?? null");
    const floor = app.slice(app.indexOf("const OpsFloor"), app.indexOf("// ---- dispatch filter editor"));
    expect(floor).toContain("stewardCmd=${dispatch?.steward ?? null}");
    expect(youDeskPassesStewardCmd());
    // no steward → the button stays off, the note names the fix and the
    // copyable example line sits under it
    expect(desk).toContain("const stewardSet = Boolean(stewardCmd)");
    expect(desk).toContain("disabled=${!stewardSet || busy}");
    expect(desk).toContain('tk("mandateNoSteward")');
    expect(desk).toContain("MANDATE_STEWARD_EXAMPLE");
    expect(desk).toContain('steward: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits');
    expect(desk).toContain("navigator.clipboard.writeText(MANDATE_STEWARD_EXAMPLE)");
    for (const key of ["mandateNoSteward", "mandateNoStewardIdle", "mandateCopyExample", "mandateCopied", "mandateCopyFailed"]) {
      expect(i18n).toContain(`${key}:`);
    }
    expect(css).toContain(".of-nosteward");
    expect(css).toContain(".of-steward-ex");
  });

  it("a live mandate row reads 'no steward — idle' when run.steward is unset", () => {
    expect(desk).toContain('tk("mandateNoStewardIdle")');
    expect(desk).toContain("stewardSet ? \"\" :");
  });

  it("the scope field is the shared FilterEditor, seeded from the dispatch filter", () => {
    // one component serves both: the kit owns it, app.js mounts it twice
    expect(kitFilter).toContain("export const FilterEditor");
    for (const name of ["splitFilter", "composeFilter", "canonicalFilter", "pickFilterToken", "isChipToken", "isPlanOpener"]) {
      expect(kitFilter).toContain(`export const ${name}`);
    }
    expect(kitIndex).toContain('export * from "./filter.js"');
    expect(app.match(/<\$\{FilterEditor\}/g)?.length).toBe(2);
    // the mandate form seeds chips+text from the current dispatch filter
    expect(desk).toContain("splitFilter(filter ?? \"\")");
    expect(desk).toContain("const [scopeChips, setScopeChips] = useState");
    expect(desk).toContain("const [scopeText, setScopeText] = useState");
    expect(desk).toContain("composeFilter(scopeChips, scopeText)");
    // the dispatch console mounts the same control with its own Apply hook
    const team = app.slice(app.indexOf("const Team = ()"));
    expect(team).toContain("onEnter=${applyDraft}");
    expect(team).toContain("suggest=${(v) => filterSug(v, tasks, plans)}");
    expect(team).toContain("Clear");
  });

  it("the form sends escalate, budget.max_hours and stop.no_progress", () => {
    expect(desk).toContain("body.escalate = [...escalate]");
    expect(desk).toContain("budget.max_hours = hours");
    expect(desk).toContain("body.stop = { no_progress: np }");
    // escalate offers 'all' plus the chosen powers
    expect(desk).toContain('toggleEscalate("all")');
    expect(desk).toContain("${[...powers].map(");
    for (const key of ["mandateEscalate", "mandateMaxHours", "mandateNoProgress"]) {
      expect(i18n).toContain(`${key}:`);
    }
    // the confirm dialog lists what was sent
    expect(desk).toContain("mandate.escalate.join");
    expect(desk).toContain("mandate.budget?.max_hours");
    expect(desk).toContain("mandate.stop?.no_progress");
    // te mandate show prints all three — the runtime check lives in
    // test/mandate.test.ts ("te mandate show lists …"); here the source
    // must show the stop rule reaching the printed line, not just parsing
    const cli = readFileSync(join(here, "../src/cli/commands/mandate.ts"), "utf8");
    expect(cli).toContain("hours≤");
    expect(cli).toContain("escalate: ");
    expect(cli).toContain("stop: no_progress≤");
  });

  it("the live row shows powers, the escalate list and hours left", () => {
    expect(desk).toContain("m.powers.join");
    expect(desk).toContain("m.escalate?.length");
    expect(desk).toContain("hoursLeft(m)");
    expect(desk).toContain("m.confirmed_at");
    expect(desk).toContain("tk(\"mandateHoursLeft\")");
    expect(css).toContain(".of-mdetail");
    expect(i18n).toContain("mandateHoursLeft:");
  });
});

function youDeskPassesStewardCmd(): boolean {
  const youStart = app.indexOf("const YourDesk");
  const you = app.slice(youStart, app.indexOf("// TE-0229", youStart));
  return you.includes("stewardCmd=${stewardCmd}");
}

describe("mandate desk — TE-0681 confirm preview", () => {
  it("both confirm paths fetch the scope preview before proposing", () => {
    // one read-only GET feeds the dialog — submit uses the typed scope,
    // the one-click path its '*'
    expect(desk).toContain("/api/mandates/preview?scope=");
    expect(desk).toContain('mandatePreview("*")');
    expect(desk).toContain("const pv = await mandatePreview(scope)");
    // a failed preview aborts before the mandate is proposed
    expect(desk).toContain("if (!pv) return;");
  });

  it("the confirm dialog shows the preview block and its warnings", () => {
    expect(desk).toContain("mandatePreviewBlock(pv, onDone)");
    expect(desk).toContain("confirmBody(");
    // the scope's count, first ids and the human-wait share
    expect(desk).toContain("pv.count");
    expect(desk).toContain("pv.ids.join");
    expect(desk).toContain("pv.waiting_human");
    // the three warnings the daemon can return
    expect(desk).toContain('w.kind === "bare_epic"');
    expect(desk).toContain("w.suggestion");
    expect(desk).toContain('w.kind === "same_model"');
    expect(desk).toContain("advice-only");
    expect(desk).toContain('w.kind === "dispatch_filter"');
  });

  it("the dispatch-filter warning offers the set-filter button", () => {
    expect(desk).toContain("MandateFilterFix");
    expect(desk).toContain('post("/api/dispatch", { filter: scope })');
    expect(desk).toContain('tk("mandateSetDispatchFilter")');
    expect(desk).toContain('tk("mandateFilterSet")');
    for (const key of ["mandateSetDispatchFilter", "mandateFilterSet"]) {
      expect(i18n).toContain(`${key}:`);
    }
    expect(css).toContain(".of-mpreview");
    expect(css).toContain(".of-mwarn");
  });
});

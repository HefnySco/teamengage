import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MANDATE_POWERS, MANDATE_NEVER_POWERS } from "../src/core/mandate/mandate.js";

// TE-0636 — the 'act as me' mandate controls on the your-desk panel.
// TEO-0011 moved the three fixed stewards to the floor: the My desk tab now
// keeps the inbox queue and one-off mandates only; the Delegate card is gone.
// web/app.js renders at module load, so like the other app.js features this
// suite asserts on its source and on the pure logic exercised in
// test/ops-floor.test.ts.

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");
const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
const i18n = readFileSync(join(here, "../web/i18n.js"), "utf8");
const dispatchSrc = readFileSync(join(here, "../src/daemon/dispatch/dispatch.ts"), "utf8");
const kitIndex = readFileSync(join(here, "../web/kit/index.js"), "utf8");
const kitFilter = readFileSync(join(here, "../web/kit/filter.js"), "utf8");

const helperStart = app.indexOf("const MANDATE_POWERS_UI");
const helperEnd = app.indexOf("// the human's desk:", helperStart);
const helpers = app.slice(helperStart, helperEnd);
const myDeskStart = app.indexOf("const MyDesk");
const myDeskEnd = app.indexOf("const SendIcon", myDeskStart);
const myDesk = app.slice(myDeskStart, myDeskEnd);
const fixedCardStart = app.indexOf("const FixedStewardCard");
const fixedCardEnd = app.indexOf("// the STEWARDS section", fixedCardStart);
const fixedCard = app.slice(fixedCardStart, fixedCardEnd);
const stewardsStart = app.indexOf("const FixedStewards");
const stewardsEnd = app.indexOf("const OpsFloor", stewardsStart);
const stewards = app.slice(stewardsStart, stewardsEnd);
const team = app.slice(app.indexOf("const Team = ()"));

describe("mandate desk after the fixed-steward move (TEO-0011)", () => {
  it("keeps the inbox on My desk and removes the Delegate card", () => {
    expect(myDeskStart).toBeGreaterThan(-1);
    expect(myDeskEnd).toBeGreaterThan(myDeskStart);
    expect(myDesk).toContain("<${DeskRow}");
    expect(myDesk).toContain("deskOpenInbox");
    expect(myDesk).not.toContain("<${DelegateCard}");
    expect(myDesk).not.toContain("deskDelegateRoom");
    expect(app).not.toContain("const DelegateCard");
    expect(app).not.toContain("delegate-start");
  });

  it("shows the fixed-three summary as the steward card and keeps one-off mandates as legacy", () => {
    expect(myDesk).toContain("stewardSummaryLine(stewardSummary)");
    expect(myDesk).toContain('tk("legacyMandates")');
    expect(myDesk).toContain('m.fixed === undefined && (m.state === "active" || m.state === "paused")');
    expect(myDesk).toContain("<${StewardCard}");
    expect(myDesk).toContain("stewardRun(dispatch?.events, m.id, steward)");
    expect(helpers).toContain('tk("legacyMandateName")');
    expect(helpers).toContain('mandateLever(m, "pause"');
    expect(helpers).toContain('mandateLever(m, "resume"');
    expect(helpers).toContain("mandateEnd");
    expect(helpers).toContain('mandateLever(m, "end"');
    expect(myDesk).toContain(".slice(0, 3)");
    expect(myDesk).toContain("d.mandate === m.id");
    const stewardCard = helpers.slice(helpers.indexOf("const StewardCard"));
    expect(stewardCard).not.toContain('tk("stewardName")');
  });

  it("uses the same fixed-steward summary for the header badge and the desk card", () => {
    expect(team).toContain("const stewardSummary = fixedStewardSummary(");
    expect(team).toContain("stewardSummaryLine(stewardSummary)");
    expect(team).toContain("stewardSummary=${stewardSummary}");
    expect(team).not.toContain("teamStewardActive");
    expect(team).not.toContain("liveMandates[0].id");
  });

  it("mounts the fixed steward section on the floor with mandates, decisions and the shared reload", () => {
    expect(team).toContain("mandates=${mandatesData?.mandates ?? []}");
    expect(team).toContain("steward=${stewardData?.decisions ?? []}");
    expect(team).toContain("onDone=${deskDone}");
    const floor = app.slice(app.indexOf("const OpsFloor"), app.indexOf("// ---- dispatch filter editor"));
    expect(floor).toContain("<${FixedStewards}");
    expect(floor).toContain("dispatch=${dsp}");
    expect(floor).toContain("mandates=${mandates}");
    expect(floor).toContain("steward=${steward}");
    expect(stewards).toContain("fixedStewardRows(mandates, dispatch?.fixed_stewards)");
    expect(stewards).toContain("fixedStewardActiveCount(rows)");
    expect(stewards).toContain('tkf("stewardsCount"');
  });

  it("Apply calls the fixed steward amend route and renders moves or the refusal item list", () => {
    expect(fixedCard).toContain("/api/mandates/${row.id}/amend");
    expect(fixedCard).toContain("stewardApplyMessage(result");
    expect(fixedCard).toContain("stewardAmendRefusals(e)");
    expect(fixedCard).toContain("of-srefitems");
    expect(fixedCard).toContain('kind: "refused"');
    expect(fixedCard).toContain('kind: "ok"');
    expect(fixedCard).toContain('"of-sapplymsg of-sapply-" + message.kind');
  });

  it("shows fixed power chips on light and full, checkboxes on custom, and never the forbidden powers", () => {
    const listMatch = /MANDATE_POWERS_UI = \[([^\]]+)\]/.exec(helpers);
    expect(listMatch).not.toBeNull();
    const uiPowers = [...listMatch![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(uiPowers).toEqual([...MANDATE_POWERS]);
    for (const never of MANDATE_NEVER_POWERS) {
      expect(uiPowers).not.toContain(never);
      expect(helpers).not.toContain(`"${never}"`);
    }
    expect(fixedCard).toContain('row.slot === "custom"');
    expect(fixedCard).toContain("of-spowcheck");
    expect(fixedCard).toContain("of-spowchip");
  });

  it("gives each fixed steward pause or resume plus the run-log lever", () => {
    expect(fixedCard).toContain('mandateLever(row, "pause"');
    expect(fixedCard).toContain('mandateLever(row, "resume"');
    expect(fixedCard).toContain("steward-log");
    expect(fixedCard).toContain("onLog?.(run.run)");
    expect(fixedCard).toContain("stewardNoLog");
    expect(fixedCard).toContain('row.id && row.state === "active"');
    expect(fixedCard).toContain('row.id && row.state === "paused"');
  });

  it("draws the seated desks, the pile, the slot colors and the reduced-motion stop", () => {
    expect(app).toContain("const SeatedStewardFigure");
    expect(app).toContain("of-sdeskfront");
    expect(stewards).toContain("fixedStewardState(row, items");
    expect(stewards).toContain("stewardPile(previews[row.slot])");
    expect(fixedCard).toContain('" of-card-active"');
    for (const cls of [".of-stewards", ".of-stewardcard", ".of-card-active", ".of-slot-light", ".of-slot-full", ".of-slot-custom", ".of-sfig", ".of-sdeskfront", ".of-slab", ".of-sspark", ".of-sscreen", ".of-sreview-prop"]) {
      expect(css).toContain(cls);
    }
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.of-sholo-stage \.of-sfig[\s\S]*?animation:\s*none !important/);
  });

  it("keeps the fixed steward labels in UI_STRINGS", () => {
    for (const key of [
      "stewardsTitle",
      "stewardsCount",
      "stewardSlotLight",
      "stewardSlotFull",
      "stewardSlotCustom",
      "stewardCurrent",
      "stewardWorking",
      "stewardReviewing",
      "stewardStandby",
      "stewardOff",
      "stewardFilterPlaceholder",
      "stewardApplying",
      "stewardApplyDone",
      "stewardCoveredBy",
      "stewardPileCount",
      "stewardNoLog",
      "stewardSummaryWorkOne",
      "stewardSummaryWorkMany",
      "stewardSummaryReviewOne",
      "stewardSummaryReviewMany",
      "legacyMandateName",
      "legacyMandates",
    ]) {
      expect(i18n).toContain(`${key}:`);
    }
  });
});

describe("mandate desk — retained one-off mandate behavior", () => {
  it("the steward decision endpoint and dispatch steward flag still feed the cards", () => {
    expect(dispatchSrc).toContain("steward: resolved.steward ?? null");
    expect(myDesk).toContain("stewardSet = Boolean(dispatch?.steward)");
    expect(helpers).toContain('tk("mandateNoStewardIdle")');
    expect(team).toContain("steward=${stewardData?.decisions ?? []}");
    expect(team).toContain('useApi("/api/steward/decisions?limit=100")');
  });

  it("the shared FilterEditor still serves the fixed filter and the dispatch console", () => {
    expect(kitFilter).toContain("export const FilterEditor");
    for (const name of ["splitFilter", "composeFilter", "canonicalFilter", "pickFilterToken", "isChipToken", "isPlanOpener"]) {
      expect(kitFilter).toContain(`export const ${name}`);
    }
    expect(kitIndex).toContain('export * from "./filter.js"');
    expect(app.match(/<\$\{FilterEditor\}/g)?.length).toBe(2);
    expect(fixedCard).toContain("splitFilter(row.scope");
    expect(fixedCard).toContain("composeFilter(scopeChips, scopeText)");
    expect(team).toContain("onEnter=${applyDraft}");
    expect(team).toContain("suggest=${(v) => filterSug(v, tasks, plans)}");
  });

  it("the one-off extend path still previews before proposing", () => {
    expect(helpers).toContain("/api/mandates/preview?scope=");
    expect(helpers).toContain("const pv = await mandatePreview(scope)");
    expect(myDesk).toContain("mandatePreview(m.scope)");
    expect(helpers).toContain("if (!pv) return");
    expect(helpers).toContain("mandatePreviewBlock(pv, onDone)");
    expect(helpers).toContain("mandateConfirmBody(");
    expect(helpers).toContain("pv.count");
    expect(helpers).toContain("pv.ids.join");
    expect(helpers).toContain("pv.waiting_human");
  });

  it("the dispatch-filter warning still offers the set-filter button", () => {
    expect(helpers).toContain("MandateFilterFix");
    expect(helpers).toContain('post("/api/dispatch", { filter: scope })');
    expect(helpers).toContain('tk("mandateSetDispatchFilter")');
    expect(helpers).toContain('tk("mandateFilterSet")');
    for (const key of ["mandateSetDispatchFilter", "mandateFilterSet"]) {
      expect(i18n).toContain(`${key}:`);
    }
    expect(css).toContain(".of-mpreview");
    expect(css).toContain(".of-mwarn");
  });

  it("the one-off steward card still reads the newest run and offers run again on an empty run", () => {
    expect(helpers).toContain('tkf("stewardRunRunning"');
    expect(helpers).toContain('tkf("stewardRunDone"');
    expect(helpers).toContain("run.started_at");
    expect(helpers).toContain("run.ended_at");
    expect(helpers).toContain("onLog?.(run.run)");
    expect(myDesk).toContain("onLog=${setRunLogId}");
    expect(myDesk).toContain("<${RunLogModal}");
    expect(myDesk).toContain("id=${runLogId}");
    expect(helpers).toContain('run?.state === "exited"');
    expect(helpers).toContain("run.decisions === 0");
    expect(helpers).toContain('tk("stewardRunNoDecisions")');
    expect(helpers).toContain('tk("stewardRunAgain")');
    expect(helpers).toContain('{ seat_reset: m.id }');
  });
});

import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/i18n.js is a plain ES module (no types) — vitest imports it as-is
import { localizePackData, pickLang, setLang, t } from "../web/i18n.js";
import { setPackData, statusLabel, statusBadge } from "../web/pack.js";

const here = dirname(fileURLToPath(import.meta.url));

afterEach(() => setLang("en"));

describe("web i18n helpers (TE-0506)", () => {
  it("pickLang keeps plain strings and picks the active language from a localized map", () => {
    expect(pickLang("ready", "ar")).toBe("ready");
    expect(pickLang({ en: "ready", ar: "جاهز" }, "ar")).toBe("جاهز");
    expect(pickLang({ en: "ready", ar: "جاهز" }, "en")).toBe("ready");
  });

  it("t reads the active language and uppercase input converts to it", () => {
    expect(t("inbox", "الوارد")).toBe("inbox");
    setLang("AR");
    expect(t("inbox", "الوارد")).toBe("الوارد");
    expect(t({ en: "board", ar: "اللوحة" })).toBe("اللوحة");
  });

  it("localizePackData picks pack labels without changing the API payload", () => {
    const apiPayload = {
      primary: "teamengage",
      packs: {
        teamengage: {
          meta: { title: { en: "TeamEngage", ar: "تيم إنغيج" } },
          statuses: [
            { id: "ready", display: { label: { en: "ready", ar: "جاهز" }, color: "primary" } },
            { id: "done", display: { label: "done", color: "success" } },
          ],
          types: [{ id: "task", display: { label: { en: "task", ar: "مهمة" }, kind: "task" } }],
          fields: { title: { kind: "string", label: { en: "title", ar: "العنوان" } } },
          transitions: [
            {
              action: "approve_plan",
              ui: { label: { en: "approve", ar: "اعتمد" }, icon: "check" },
            },
            {
              action: "reject",
              ui: [
                { label: { en: "reject", ar: "أعد" }, icon: "x" },
                { label: "reject & release", icon: "unlock" },
              ],
            },
          ],
        },
      },
    };
    const localized = localizePackData(apiPayload, "ar");
    const pack = localized.packs.teamengage;
    expect(pack.meta.title).toBe("تيم إنغيج");
    expect(pack.statuses[0].display.label).toBe("جاهز");
    expect(pack.statuses[1].display.label).toBe("done");
    expect(pack.types[0].display.label).toBe("مهمة");
    expect(pack.fields.title.label).toBe("العنوان");
    expect(pack.transitions[0].ui.label).toBe("اعتمد");
    expect(pack.transitions[1].ui[0].label).toBe("أعد");
    expect(pack.transitions[1].ui[1].label).toBe("reject & release");
    expect(apiPayload.packs.teamengage.statuses[0].display.label).toEqual({ en: "ready", ar: "جاهز" });
  });

  it("app.js stores localized pack data and re-renders on a language switch", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain('from "./i18n.js"');
    expect(app).toContain("pack.setPackData(localizePackData(r))");
    expect(app).toContain("onLang(() => refreshPack())");
    expect(app).toContain("useLang()");
    // TE-0659: the hint-label pickLang moved with the shared fire flow into
    // the kit — the item bar and the row buttons resolve it there
    const fire = readFileSync(join(here, "../web/kit/item-fire.js"), "utf8");
    expect(fire).toContain("pickLang(h.label)");
  });

  it("TE-0817: a type's status_display localizes and overrides only its own type", () => {
    const apiPayload = {
      primary: "teamengage",
      packs: {
        teamengage: {
          statuses: [
            { id: "done", display: { label: { en: "done", ar: "منجز" }, color: "success" } },
          ],
          types: [
            { id: "task", display: { label: "task" } },
            {
              id: "skill",
              display: { label: "skill" },
              status_display: {
                done: { label: { en: "active", ar: "نشط" }, color: "primary", icon: "check" },
              },
            },
          ],
        },
      },
    };
    // the API payload keeps both languages; the active one renders
    setPackData(localizePackData(apiPayload, "en"));
    expect(statusLabel("done", "skill")).toBe("active");
    expect(statusLabel("done", "task")).toBe("done");
    expect(statusLabel("done")).toBe("done");
    expect(statusBadge("done", "skill")).toBe("text-bg-primary");
    expect(statusBadge("done", "task")).toBe("text-bg-success");
    setPackData(localizePackData(apiPayload, "ar"));
    expect(statusLabel("done", "skill")).toBe("نشط");
    expect(statusLabel("done", "task")).toBe("منجز");
    // the payload itself is untouched — localization is a render copy
    expect(apiPayload.packs.teamengage.types[1].status_display.done.label).toEqual({
      en: "active",
      ar: "نشط",
    });
    setPackData({ primary: "", packs: {} });
  });

  it("the control markup is the common navbar control and Arabic owns lang+dir", () => {
    const source = readFileSync(join(here, "../web/i18n.js"), "utf8");
    expect(source).toContain('host.id = "te-lang-picker"');
    expect(source).toContain('button.textContent = code === "ar" ? "ع" : "E"');
    expect(source).toContain('document.documentElement.dir = activeLang === "ar" ? "rtl" : "ltr"');
    expect(source).toContain('params.set("lang", activeLang)');
    expect(source).toContain("localStorage.setItem(langStoreKey, activeLang)");
  });
});

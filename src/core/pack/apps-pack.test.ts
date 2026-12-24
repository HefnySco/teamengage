import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import {
  loadPack,
  packCandidates,
  resolveWorkspacePackPath,
  validatePack,
  validateRegistry,
  type Pack,
} from "./load.js";
import { documentNodeFromText } from "../files/documents.js";

/**
 * TE-0329: the apps pack — the App type, its kinds and its edges declared
 * in pack YAML only (docs/KERNEL.md 'The App layer', TE-0323 design). The
 * pack must load and validate through the same loader the teamengage
 * pack uses, and the registry of all three packs (apps, teamengage, ops)
 * must validate — the ops-side App edges (`installed_on`, `target_app`,
 * `prebuild`/`postbuild`) resolve their `to: [apps:app]` targets there.
 */

const PACK_PATH = packCandidates("apps").find((p) => p.includes("packs/apps/pack.yaml"))!;
const TE_PATH = packCandidates("teamengage").find((p) => p.includes("packs/teamengage/pack.yaml"))!;
const OPS_PATH = packCandidates("ops").find((p) => p.includes("packs/ops/pack.yaml"))!;

const pack: Pack = loadPack(PACK_PATH, "apps");
const packText = readFileSync(PACK_PATH, "utf8");
const teamengage: Pack = loadPack(TE_PATH, "teamengage");
const ops: Pack = loadPack(OPS_PATH, "ops");

describe("the apps pack (TE-0329)", () => {
  it("loads with loadPack() and validates with validatePack()", () => {
    expect(pack.name).toBe("apps");
    const raw = YAML.parse(packText);
    expect(() => validatePack(raw, PACK_PATH)).not.toThrow();
  });

  it("validateRegistry passes with the teamengage and ops packs", () => {
    const reg = validateRegistry([pack, teamengage, ops]);
    expect([...reg.keys()]).toEqual(["apps", "teamengage", "ops"]);
  });

  it("declares the app type as a keyed document node", () => {
    const app = pack.types.find((t) => t.id === "app")!;
    expect(app.claimable).toBe(false);
    expect(app.files).toBe("apps/*.app.md");
    expect(app.keys).toEqual(["id", "repo", "aliases"]);
    expect(app.statuses).toEqual(["active", "stub"]);
    expect(app.initial).toBe("active");
  });

  it("kind is an open enum in pack data — a new kind needs no code change", () => {
    const raw = YAML.parse(packText);
    const kind = raw.fields.kind;
    expect(kind.kind).toBe("enum");
    for (const k of ["module", "server", "tool", "script", "common_lib"]) {
      expect(kind.values, `kind ${k}`).toContain(k);
    }
    // the same file with one more kind value still validates — a
    // workspace extends the list in pack data, never in code
    kind.values = [...kind.values, "drone"];
    expect(() => validatePack(raw, PACK_PATH)).not.toThrow();
  });

  it("declares the App edges the design names — uses on the App, the rest on their own packs", () => {
    const relIds = (p: Pack) => (p.relations ?? []).map((r) => r.id);
    expect(relIds(pack)).toEqual(expect.arrayContaining(["uses", "applies_to", "derived_from"]));
    expect(relIds(ops)).toEqual(
      expect.arrayContaining(["installed_on", "target_app", "prebuild", "postbuild"]),
    );
    // installed_on — machine → App over the existing apps: object list
    const installed = (ops.relations ?? []).find((r) => r.id === "installed_on")!;
    expect(installed.field).toBe("apps");
    expect(installed.to).toEqual(["apps:app"]);
    expect(installed.resolve).toEqual({ member: "name" });
    expect(installed.instance_fields?.version?.observed?.max_age).toBe("30d");
    // target_app — targets.app strings resolve through the App's keys
    const target = (ops.relations ?? []).find((r) => r.id === "target_app")!;
    expect(target.field).toBe("app");
    expect(target.to).toEqual(["apps:app"]);
    expect(target.resolve).toBe("keys");
    // prebuild/postbuild — two ordered, match-discriminated relations on hooks
    for (const [id, phase] of [
      ["prebuild", "prebuild"],
      ["postbuild", "postbuild"],
    ] as const) {
      const hook = (ops.relations ?? []).find((r) => r.id === id)!;
      expect(hook.field).toBe("hooks");
      expect(hook.to).toEqual(["apps:app"]);
      expect(hook.ordered).toBe(true);
      expect(hook.match).toEqual({ phase });
    }
    // uses — App → App
    const uses = (pack.relations ?? []).find((r) => r.id === "uses")!;
    expect(uses.to).toEqual(["app"]);
  });

  it("declares the links field for App link declarations (TE-0860)", () => {
    const raw = YAML.parse(packText);
    expect(raw.fields.links).toMatchObject({
      kind: "array",
      items: "object",
      optional: true,
    });
    const app = pack.types.find((t) => t.id === "app")!;
    expect(app.fields).toContain("links");
  });

  it("derives the content sha256 — with version it names one contract revision exactly (TE-0865)", () => {
    const raw = YAML.parse(packText);
    const appRaw = (raw.types as { id: string }[]).find((t) => t.id === "app")!;
    expect((appRaw as { document?: unknown }).document).toEqual({ sha256: "sha256" });
    expect(raw.fields.sha256).toMatchObject({ kind: "string", optional: true });
    const app = pack.types.find((t) => t.id === "app")!;
    expect(app.fields).toContain("sha256");
    // the derivation fills meta.sha256 from the file bytes — never a stored field
    const text = `---\nid: sim\ntitle: Simulator\nkind: module\nversion: 2\n---\n\n## Endpoints\nx\n`;
    const doc = documentNodeFromText(text, "apps/sim.app.md", pack, app);
    expect(doc.meta.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(doc.storedFields.has("sha256")).toBe(false);
    // one byte difference is another revision — the identity is content-exact
    const other = documentNodeFromText(text.replace("x\n", "y\n"), "apps/sim.app.md", pack, app);
    expect(other.meta.sha256).not.toBe(doc.meta.sha256);
  });
});

/**
 * TE-0846: optional App design profiles (the E1-01 contract) — the pack
 * declares the profile ids as data, the `app` type admits the
 * `design_profiles` selection field and its layout shows every selected
 * role. `kind` stays the operational kind; profiles are architectural
 * roles, never new types or a special mixed value.
 */
describe("design profiles (TE-0846)", () => {
  const appType = () => pack.types.find((t) => t.id === "app")!;
  const appDoc = (frontmatter: string) =>
    `---\n${frontmatter}\n---\n\n## Purpose\nx\n`;

  it("declares the profile ids as a pack list — lowercase, like the kind vocabulary", () => {
    const raw = YAML.parse(packText);
    const ids = (raw.profiles as { id: string }[]).map((p) => p.id);
    for (const p of [
      "database",
      "web",
      "mobile",
      "api",
      "middleware",
      "binary",
      "library",
      "firmware",
      "infrastructure",
      "hardware",
    ]) {
      expect(ids, `profile ${p}`).toContain(p);
    }
    // the pack case policy — declared ids are lowercase, never refused on case
    for (const id of ids) expect(id).toBe(id.toLowerCase());
    // profiles are not App types — the type list is unchanged
    expect(pack.types.map((t) => t.id).sort()).toEqual(["app", "guideline"]);
  });

  it("the app type admits design_profiles and its layout places it as tags", () => {
    const raw = YAML.parse(packText);
    expect(raw.fields.design_profiles).toMatchObject({
      kind: "array",
      items: "string",
      optional: true,
    });
    const app = appType();
    expect(app.fields).toContain("design_profiles");
    const sec = (app.layout?.sections ?? []).find(
      (s): s is Exclude<typeof s, string> => typeof s !== "string" && s.id === "profiles",
    );
    expect(sec).toBeDefined();
    expect(sec!.hide_empty).toBe(true);
    expect(sec!.fields).toEqual([{ field: "design_profiles", widget: "tags", hide_empty: true }]);
  });

  it("an App with no profile loads unchanged — kind, aliases, skill and uses do not move", () => {
    const doc = documentNodeFromText(
      appDoc(
        "id: web\ntitle: Web app\nkind: module\naliases: [webapp]\nskill: te-webclient-engineer\nuses: [de_comm]",
      ),
      "apps/web.app.md",
      pack,
      appType(),
    );
    expect(doc.meta.design_profiles).toBeUndefined();
    expect(doc.storedFields.has("design_profiles")).toBe(false);
    expect(doc.meta.kind).toBe("module");
    expect(doc.meta.aliases).toEqual(["webapp"]);
    expect(doc.meta.skill).toBe("te-webclient-engineer");
    expect(doc.meta.uses).toEqual(["de_comm"]);
    expect(doc.meta.status).toBe("active");
  });

  it("one database role, one web role and several roles share the same operational kind", () => {
    for (const [id, profiles] of [
      ["db", ["database"]],
      ["web", ["web"]],
      ["mid", ["database", "web"]],
    ] as const) {
      const doc = documentNodeFromText(
        appDoc(`id: ${id}\nkind: module\ndesign_profiles: [${profiles.join(", ")}]`),
        `apps/${id}.app.md`,
        pack,
        appType(),
      );
      expect(doc.meta.kind).toBe("module");
      expect(doc.meta.design_profiles).toEqual([...profiles]);
      expect(doc.storedFields.has("design_profiles")).toBe(true);
    }
  });

  it("profile names follow the pack case policy — case alone causes no error", () => {
    const doc = documentNodeFromText(
      appDoc("id: web\nkind: module\ndesign_profiles: [Web, DATABASE]"),
      "apps/web.app.md",
      pack,
      appType(),
    );
    expect(doc.meta.design_profiles).toEqual(["Web", "DATABASE"]);
  });

  it("a workspace pack file extends the profile list with no code change", () => {
    const wsRoot = mkdtempSync(join(tmpdir(), "te-apps-ext-"));
    try {
      const plansDir = join(wsRoot, ".teamengage");
      mkdirSync(plansDir, { recursive: true });
      const dir = join(wsRoot, "packs", "apps");
      mkdirSync(dir, { recursive: true });
      const hardware = '  - {id: hardware,       note: "physical components"}';
      const extended = packText.replace(
        hardware,
        `${hardware}\n  - {id: robotics,       note: "robotics workcell"}`,
      );
      expect(extended).not.toBe(packText);
      const p = join(dir, "pack.yaml");
      writeFileSync(p, extended);
      // the workspace's own pack wins over the shipped one (K-d)
      expect(resolveWorkspacePackPath(plansDir, "apps")).toBe(p);
      const ext = loadPack(p);
      const ids = (YAML.parse(readFileSync(p, "utf8")).profiles as { id: string }[]).map(
        (x) => x.id,
      );
      expect(ids).toContain("robotics");
      // and a document may select it — the field is a plain string list
      const doc = documentNodeFromText(
        appDoc("id: arm\nkind: module\ndesign_profiles: [robotics]"),
        "apps/arm.app.md",
        ext,
        ext.types.find((t) => t.id === "app")!,
      );
      expect(doc.meta.design_profiles).toEqual(["robotics"]);
    } finally {
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});

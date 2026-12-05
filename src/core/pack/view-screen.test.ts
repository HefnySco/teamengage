import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { validatePack, PackError, type Pack } from "./load.js";
import { packScreenFile, screenPathProblem, WEB_KIT_MAJOR } from "./screens.js";

/**
 * TE-0578 / PS4: a view's `screen:`/`kit:` fields. Pack load checks the
 * module exists inside the pack folder and the kit major matches the web
 * kit — both refusals name the view.
 */

const FIXTURE_YAML = `name: alpha
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft, open], agent: [active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: task}
fields:
  title: {kind: string}
transitions:
  - {action: open, from: [draft], to: open, by: any}
views:
  - id: tasks
    kind: list
    types: [task]
`;

/** A scratch pack folder — pack.yaml need not exist; validatePack takes the parsed spec. */
function packDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "te-pack-screen-"));
  mkdirSync(join(dir, "screens"), { recursive: true });
  writeFileSync(join(dir, "screens", "hello.js"), "export default () => null;\n");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const rawWithView = (view: Record<string, unknown>) => {
  const raw = YAML.parse(FIXTURE_YAML);
  raw.views = [{ id: "tasks", kind: "list", types: ["task"], ...view }];
  return raw;
};

describe("pack view screens (TE-0578 / PS4)", () => {
  it("loads a view whose screen exists inside the pack folder, kit major matching", () => {
    const { dir, cleanup } = packDir();
    try {
      const pack: Pack = validatePack(
        rawWithView({ screen: "screens/hello.js", kit: WEB_KIT_MAJOR }),
        join(dir, "pack.yaml"),
      );
      expect(pack.views?.[0].screen).toBe("screens/hello.js");
      expect(pack.dir).toBe(dir);
      expect(packScreenFile(pack, pack.views?.[0])).toBe(join(dir, "screens", "hello.js"));
    } finally {
      cleanup();
    }
  });

  it("a screen path outside the pack folder is a pack load error naming the view", () => {
    const { dir, cleanup } = packDir();
    try {
      expect(() =>
        validatePack(rawWithView({ screen: "../escape.js" }), join(dir, "pack.yaml")),
      ).toThrow(PackError);
      expect(() =>
        validatePack(rawWithView({ screen: "../escape.js" }), join(dir, "pack.yaml")),
      ).toThrow(/view 'tasks'.*escapes the pack folder/);
      expect(() =>
        validatePack(rawWithView({ screen: "/etc/passwd" }), join(dir, "pack.yaml")),
      ).toThrow(/absolute/);
    } finally {
      cleanup();
    }
  });

  it("a symlinked screen that points outside the pack folder is a pack load error", () => {
    const { dir, cleanup } = packDir();
    try {
      const outsideDir = mkdtempSync(join(tmpdir(), "te-pack-outside-"));
      const outside = join(outsideDir, "outside.js");
      writeFileSync(outside, "export default () => null;\n");
      symlinkSync(outside, join(dir, "screens", "linked.js"));
      try {
        expect(() =>
          validatePack(rawWithView({ screen: "screens/linked.js" }), join(dir, "pack.yaml")),
        ).toThrow(/view 'tasks'.*escapes the pack folder through a symlink/);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      cleanup();
    }
  });

  it("a screen file that does not exist is a pack load error", () => {
    const { dir, cleanup } = packDir();
    try {
      expect(() =>
        validatePack(rawWithView({ screen: "screens/missing.js" }), join(dir, "pack.yaml")),
      ).toThrow(/view 'tasks'.*does not exist/);
      // a directory is not a screen module either
      expect(() =>
        validatePack(rawWithView({ screen: "screens" }), join(dir, "pack.yaml")),
      ).toThrow(/not a file/);
    } finally {
      cleanup();
    }
  });

  it("a kit major that differs from the web kit is a pack load error naming the view", () => {
    const { dir, cleanup } = packDir();
    try {
      expect(() =>
        validatePack(rawWithView({ screen: "screens/hello.js", kit: WEB_KIT_MAJOR + 1 }), join(dir, "pack.yaml")),
      ).toThrow(PackError);
      expect(() =>
        validatePack(rawWithView({ screen: "screens/hello.js", kit: WEB_KIT_MAJOR + 1 }), join(dir, "pack.yaml")),
      ).toThrow(new RegExp(`view 'tasks'.*kit major ${WEB_KIT_MAJOR + 1}`));
      // kit without a screen is inert but legal
      expect(() =>
        validatePack(rawWithView({ kit: WEB_KIT_MAJOR }), join(dir, "pack.yaml")),
      ).not.toThrow();
    } finally {
      cleanup();
    }
  });

  it("WEB_KIT_MAJOR is the major half of the web kit's KIT_VERSION", () => {
    const kitIndex = fileURLToPath(new URL("../../../web/kit/index.js", import.meta.url));
    const src = readFileSync(kitIndex, "utf8");
    const m = /KIT_VERSION\s*=\s*"(\d+)/.exec(src);
    expect(m, "web/kit/index.js KIT_VERSION not found").not.toBeNull();
    expect(Number(m![1])).toBe(WEB_KIT_MAJOR);
  });

  it("packScreenFile re-checks at serve time — a deleted file answers undefined", () => {
    const { dir, cleanup } = packDir();
    try {
      const pack: Pack = validatePack(
        rawWithView({ screen: "screens/hello.js" }),
        join(dir, "pack.yaml"),
      );
      const view = pack.views![0];
      expect(packScreenFile(pack, view)).toBe(join(dir, "screens", "hello.js"));
      rmSync(join(dir, "screens", "hello.js"));
      expect(packScreenFile(pack, view)).toBeUndefined();
      expect(packScreenFile(pack, { ...view, screen: "../x.js" })).toBeUndefined();
      expect(packScreenFile({ ...pack, dir: undefined }, view)).toBeUndefined();
      expect(screenPathProblem(dir, "screens/hello.js")).toContain("does not exist");
    } finally {
      cleanup();
    }
  });
});

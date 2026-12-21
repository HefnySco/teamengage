import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";

/**
 * TE-0845: one file under .artifacts/ links to several nodes — an App and a
 * machine — each `## Artifacts` entry carrying its own link metadata
 * (purpose, revision, source, viewers). Fixture workspace: overlay mode,
 * packs [teamengage, apps, ops]; one App doc, one machine doc (with a
 * legacy artifact line), one task item.
 */

let home: string;
let root: string;
let plans: string;
let ws: LoadedWorkspace;
let store: PlansStore;

const APP = () => join(root, "apps", "demo.app.md");
const MACHINE = () => join(root, "machines", "rpi5.machine.md");
const SHARED = ".artifacts/_root/shared-disc-shot.png";

const HUMAN = { kind: "human", session: "human", machine: "test" } as const;

const APP_DOC =
  "---\nid: app-demo\ntitle: demo app\nstatus: active\nkind: module\n" +
  "repo: droneengage_demo\n---\n\nthe demo app\n";

const MACHINE_DOC =
  "---\nid: rpi5\ntitle: Pi 5\nhost: rpi5.local\n---\n\nfield notes\n\n" +
  "## Artifacts\n\n- shots/legacy.png — legacy line, no metadata\n";

const artifactOf = (node: string, path: string) =>
  store.idx.get(node)!.artifacts.find((a) => a.path === path);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-shared-artifact-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  mkdirSync(join(root, "machines"), { recursive: true });
  mkdirSync(join(root, ".artifacts", "_root"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps, ops]\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: WS-0001\nstatus: ready\nversion: 1\n---\n\n" +
      "## Summary\nx\n",
  );
  writeFileSync(APP(), APP_DOC);
  writeFileSync(MACHINE(), MACHINE_DOC);
  // the discussion screenshot — already under .artifacts/, so attach only links it
  writeFileSync(join(root, SHARED), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });

  ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("shared artifact links (TE-0845)", () => {
  it("one .artifacts file links to an App and a machine — one physical file, distinct purposes", async () => {
    const app = await store.attachArtifact(
      "app-demo",
      {
        path: SHARED,
        caption: "discussion screenshot",
        purpose: "Approval",
        revision: "cap-42",
        source: "DISC-0007",
        viewers: ["board"],
      },
      HUMAN,
    );
    expect(app).toMatchObject({ path: "_root/shared-disc-shot.png", copied: false });
    const machine = await store.attachArtifact(
      "rpi5",
      { path: SHARED, caption: "navigation reference", purpose: "reference" },
      HUMAN,
    );
    expect(machine).toMatchObject({ path: "_root/shared-disc-shot.png", copied: false });

    // one physical file — the second attach copied nothing
    const files = readdirSync(join(root, ".artifacts", "_root")).filter((f) =>
      f.includes("shared-disc-shot"),
    );
    expect(files).toEqual(["shared-disc-shot.png"]);

    const appText = readFileSync(APP(), "utf8");
    expect(appText).toContain("- _root/shared-disc-shot.png — discussion screenshot");
    expect(appText).toContain("  purpose: approval");
    expect(appText).toContain("  revision: cap-42");
    expect(appText).toContain("  source: DISC-0007");
    expect(appText).toContain("  viewers: board");
    const machineText = readFileSync(MACHINE(), "utf8");
    expect(machineText).toContain("- _root/shared-disc-shot.png — navigation reference");
    expect(machineText).toContain("  purpose: reference");
    // the machine's legacy line is untouched
    expect(machineText).toContain("- shots/legacy.png — legacy line, no metadata");

    const onApp = artifactOf("app-demo", "_root/shared-disc-shot.png")!;
    expect(onApp.purpose).toBe("approval");
    expect(onApp.revision).toBe("cap-42");
    expect(onApp.source).toBe("DISC-0007");
    expect(onApp.viewers).toEqual(["board"]);
    const onMachine = artifactOf("rpi5", "_root/shared-disc-shot.png")!;
    expect(onMachine.purpose).toBe("reference");
    expect(onMachine.revision).toBeUndefined();
    expect(onMachine.source).toBeUndefined();
  });

  it("after reload each reader reports the same origin and revision; a reference is not an approval", async () => {
    // reload = re-parse both document files through the index
    await store.idx.upsertFile(APP());
    await store.idx.upsertFile(MACHINE());
    const onApp = artifactOf("app-demo", "_root/shared-disc-shot.png")!;
    const onMachine = artifactOf("rpi5", "_root/shared-disc-shot.png")!;
    expect(onApp.revision).toBe("cap-42");
    expect(onApp.source).toBe("DISC-0007");
    expect(onMachine.revision).toBeUndefined();
    // the navigation link stays a reference — nothing records or implies approval
    expect(onMachine.purpose).toBe("reference");
    expect(onApp.purpose).toBe("approval"); // a label on this link only
    expect(store.idx.get("app-demo")!.meta.status).toBe("active");
    expect(store.idx.get("rpi5")!.meta.status).toBe("active");
    // the legacy line still parses with no metadata keys
    const legacy = artifactOf("rpi5", "shots/legacy.png")!;
    expect(legacy.purpose).toBeUndefined();
    expect(legacy.revision).toBeUndefined();
    expect(legacy.source).toBeUndefined();
  });

  it("a re-attach is a no-op — a new revision does not silently replace prior evidence", async () => {
    const again = await store.attachArtifact(
      "app-demo",
      {
        path: SHARED,
        caption: "discussion screenshot",
        purpose: "approval",
        revision: "cap-43",
        source: "DISC-0007",
      },
      HUMAN,
    );
    expect(again.already).toBe(true);
    const appText = readFileSync(APP(), "utf8");
    expect(appText).toContain("  revision: cap-42");
    expect(appText).not.toContain("cap-43");
    expect(appText.match(/shared-disc-shot\.png/g)).toHaveLength(1);
  });

  it("detach one link — the other links still resolve and the file stays", async () => {
    await store.detachArtifact("app-demo", "_root/shared-disc-shot.png", HUMAN);
    const appText = readFileSync(APP(), "utf8");
    expect(appText).not.toContain("shared-disc-shot.png");
    // the whole metadata block went with the line — no orphan keys
    expect(appText).not.toContain("purpose: approval");
    expect(appText).not.toContain("revision: cap-42");
    // the machine's link still resolves to the same physical file
    expect(artifactOf("rpi5", "_root/shared-disc-shot.png")).toBeDefined();
    expect(existsSync(join(root, SHARED))).toBe(true);
    // an explicit new link may carry the new revision — that is a new entry, not a silent replace
    await store.attachArtifact(
      "app-demo",
      { path: SHARED, caption: "discussion screenshot v2", revision: "cap-43" },
      HUMAN,
    );
    expect(readFileSync(APP(), "utf8")).toContain("  revision: cap-43");
    expect(artifactOf("app-demo", "_root/shared-disc-shot.png")!.revision).toBe("cap-43");
  });

  it("reuse retains !sensitive; a conflicting file is refused without losing content", async () => {
    // a second .artifacts file, linked sensitive on the App
    writeFileSync(join(root, ".artifacts", "_root", "pin.png"), Buffer.from([1]));
    await store.attachArtifact(
      "app-demo",
      { path: ".artifacts/_root/pin.png", caption: "pin", sensitive: true },
      HUMAN,
    );
    const before = readFileSync(APP(), "utf8");
    expect(before).toContain("- _root/pin.png — pin !sensitive");
    // re-attaching the same link is a no-op — the marker stays
    const again = await store.attachArtifact(
      "app-demo",
      { path: ".artifacts/_root/pin.png", caption: "pin", sensitive: true },
      HUMAN,
    );
    expect(again.already).toBe(true);
    expect(readFileSync(APP(), "utf8")).toBe(before);

    // a different file with the same target name is refused before any write
    mkdirSync(join(root, "mockups", "v1"), { recursive: true });
    mkdirSync(join(root, "mockups", "v2"), { recursive: true });
    writeFileSync(join(root, "mockups", "v1", "report.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(root, "mockups", "v2", "report.png"), Buffer.from([9, 9, 9]));
    const first = await store.attachArtifact(
      "WS-0001",
      { path: "mockups/v1/report.png", caption: "report v1" },
      HUMAN,
    );
    expect(first.path).toBe("_root/ws-0001-report.png");
    const itemFile = join(plans, "items", "WS", "WS-0001.md");
    const itemBefore = readFileSync(itemFile, "utf8");
    await expect(
      store.attachArtifact(
        "WS-0001",
        { path: "mockups/v2/report.png", caption: "report v2" },
        HUMAN,
      ),
    ).rejects.toThrow(/different content/);
    // no partial write: the item file and the stored artifact are unchanged
    expect(readFileSync(itemFile, "utf8")).toBe(itemBefore);
    expect(readFileSync(join(root, ".artifacts", first.path))).toEqual(
      Buffer.from([1, 2, 3]),
    );
  });

  it("a bad purpose is refused; case is converted", async () => {
    await expect(
      store.attachArtifact(
        "WS-0001",
        { path: "mockups/v1/report.png", caption: "x", purpose: "approve-ish" },
        HUMAN,
      ),
    ).rejects.toThrow(/purpose/);
    const r = await store.attachArtifact(
      "WS-0001",
      { path: "mockups/v1/report.png", caption: "report v1", purpose: "SOURCE" },
      HUMAN,
    );
    expect(r.already).toBe(true); // same path — the earlier link stands
  });
});

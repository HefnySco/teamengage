import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  cpSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { loadWorkspacePacks } from "../src/core/pack/load.js";
import { documentBodyText } from "../web/task-sheet.js";
import { artifactViewer, setPackData } from "../web/pack.js";
import type { IndexedItem } from "../src/core/index/index.js";

/**
 * TE-0853 / E1-14 — the web half of the pilot: the item page's technical
 * tab (documentBodyText) and the pack-declared artifact viewer resolution
 * (artifactViewer) run against the same synthetic Ticketing workspace as
 * engineering-pilot.test.ts. The served /api/pack shape is rebuilt with
 * loadWorkspacePacks — the same packs the daemon serves — so the viewer
 * declarations of the unrelated `notekeeper` pack drive the fallback
 * checks. Every check repeats after a full store reload.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(repoRoot, "test", "fixtures", "engineering", "pilot", "ws");

let home: string;
let root: string;
let plans: string;
let store: PlansStore;

const item = (id: string) => store.idx.get(id) as IndexedItem;

const usePilotPacks = () => {
  const { primary, packs } = loadWorkspacePacks(plans);
  const out: Record<string, unknown> = {};
  for (const [name, pack] of packs) {
    const { statusIds: _s, terminal: _t, dir: _d, ...spec } = pack as Record<
      string,
      unknown
    >;
    out[name] = spec;
  }
  setPackData({ primary, packs: out, kernel: { finding_states: [] } });
};

function pageAndViewerChecks() {
  // the item page's technical tab — the indexed preamble and `## `
  // sections in source order, minus the sections the page draws elsewhere
  const web = documentBodyText(item("ticketing-web"));
  expect(web).toBeDefined();
  for (const needle of [
    "Preact is the selected UI library",
    "English and Arabic",
    "Which technology implements the Web App?",
    "_root/ticketing-nav-en.png",
    "_root/ticketing-nav-ar.png",
    "No test run is recorded",
  ]) {
    expect(web).toContain(needle);
  }
  const mw = documentBodyText(item("ticketing-middleware"));
  expect(mw).toContain("Node.js implements the Middleware");
  expect(mw).toContain("Which technology implements the Middleware?");
  const db = documentBodyText(item("ticketing-database"));
  expect(db).toContain("SQL schema: TBD");
  expect(db).toContain("PostgreSQL or MySQL");
  const machine = documentBodyText(item("pilot-rig"));
  expect(machine).toContain("_root/ticketing-nav-en.png");
  expect(machine).toContain("purpose: source");
  expect(machine).toContain("revision: nav-en-2026-12-21");

  // a legacy App keeps its preamble-only body; the unrelated pack's note
  // shows its own sections
  expect(documentBodyText(item("legacy-export"))).toContain("Exports tickets to CSV");
  const note = documentBodyText(item("field-guide"));
  expect(note).toContain("## Reference");
  expect(note).toContain("field-guide-api.yaml");

  // artifact viewer resolution on the pilot's served packs — the
  // notekeeper declarations drive preference and fallback
  const webArts = item("ticketing-web").artifacts;
  const en = webArts.find((a) => a.path.endsWith("nav-en.png"))!;
  const ar = webArts.find((a) => a.path.endsWith("nav-ar.png"))!;
  // no preference — the kind chain picks the declared native image viewer
  expect(artifactViewer(en, "app")).toMatchObject({
    kind: "native",
    viewer: { id: "board-img" },
  });
  // the link prefers spec-render, which does not cover png — fallback
  // lands on the native image viewer, never a launch
  expect(ar.viewers).toEqual(["spec-render"]);
  expect(artifactViewer(ar, "app")).toMatchObject({
    kind: "native",
    viewer: { id: "board-img" },
  });
  const machineShared = item("pilot-rig").artifacts.find((a) =>
    a.path.endsWith("nav-en.png"),
  )!;
  expect(machineShared).toMatchObject({
    purpose: "source",
    revision: "nav-en-2026-12-21",
    source: "DISC-ticketing-nav",
  });
  expect(artifactViewer(machineShared, "machine")).toMatchObject({
    kind: "native",
    viewer: { id: "board-img" },
  });

  const noteArts = item("field-guide").artifacts;
  const yaml = noteArts.find((a) => a.path.endsWith(".yaml"))!;
  const blob = noteArts.find((a) => a.path.endsWith(".blob"))!;
  // the declared external viewer covers yaml — the pane names it
  expect(artifactViewer(yaml, "note")).toMatchObject({
    kind: "external",
    viewer: { id: "spec-render", tool: "notekeeper-render" },
  });
  // spec-render does not cover .blob and the built-in preview does not
  // either — a usable file reference remains
  expect(artifactViewer(blob, "note")).toEqual({ kind: "file" });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-eng-pilot-web-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  cpSync(FIXTURE, root, { recursive: true });
  // .teamengage/ is gitignored — the workspace config ships as a string
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ticketing-pilot\nprefix: TP\nmode: overlay\ncommit: false\npacks: [teamengage, apps, ops, notekeeper]\n",
  );

  const artSrc = join(root, "art-src");
  const artDst = join(root, ".artifacts", "_root");
  for (const f of readdirSync(artSrc)) {
    if (!f.endsWith(".png.b64")) continue;
    writeFileSync(
      join(artDst, f.replace(/\.b64$/, "")),
      Buffer.from(readFileSync(join(artSrc, f), "utf8").trim(), "base64"),
    );
  }
  rmSync(artSrc, { recursive: true, force: true });

  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
  usePilotPacks();
}, 30_000);

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("the pilot on the item page and artifact viewers (TE-0853)", () => {
  it("documentBodyText and artifactViewer answer the pilot question's page side", () => {
    pageAndViewerChecks();
  });

  it("the same checks run after a full reload", async () => {
    await store.init();
    usePilotPacks();
    pageAndViewerChecks();
  });
});

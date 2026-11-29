import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Index } from "../index/index.js";
import { validate } from "../validate/validate.js";

/**
 * TE-0325 (K-e) — per-type document files: a pack type's `files:` glob
 * names documents in the task folder; the index reads each as a node of
 * the type — frontmatter for the fields, the body for the sections. A
 * file that fails the type's field set is a `te validate` finding, never
 * a load refusal. A type with no `files` glob behaves as before.
 *
 * The fixture: a workspace whose `alpha` pack declares `app` document
 * nodes under `apps/*.app.md` plus a `box` type with no glob.
 */

const roots: string[] = [];

function makeWorkspace(): { wsRoot: string; plansDir: string } {
  const wsRoot = mkdtempSync(join(tmpdir(), "te-docs-ws-"));
  roots.push(wsRoot);
  const plansDir = join(wsRoot, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    "name: ws\nprefix: WS\nplans: .teamengage\npacks: [alpha]\n",
  );
  return { wsRoot, plansDir };
}

function makePack(wsRoot: string, yaml: string): void {
  const dir = join(wsRoot, "packs", "alpha");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pack.yaml"), yaml);
}

function writeDoc(wsRoot: string, rel: string, text: string): void {
  const p = join(wsRoot, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

const ALPHA = `name: alpha
version: "0.1.0"
phases: [draft, ready, closed]
statuses:
  - {id: proposed,   phase: draft}
  - {id: active,     phase: ready}
  - {id: superseded, phase: closed, terminal: true, closed_as: archived}
turn: {human: [proposed], agent: [active, superseded]}
actors: [agent, human, daemon]
types:
  - id: app
    claimable: false
    files: 'apps/*.app.md'
    statuses: [active]
    initial: active
    fields: [id, title, status, kind, repo]
    required: [id, title, kind]
  - {id: box}
transitions:
  - {action: activate, from: [proposed], to: active, by: human}
fields:
  id:     {kind: string}
  title:  {kind: string, optional: true}
  status: {kind: enum, values_ref: statuses, default: proposed}
  kind:   {kind: enum, values: [module, server, tool]}
  repo:   {kind: string, optional: true}
`;

const fields = (it: { meta: unknown }) => it.meta as Record<string, unknown>;

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("per-type document files (TE-0325 / K-e)", () => {
  it("the index holds one node for each file the glob matches", async () => {
    const { wsRoot, plansDir } = makeWorkspace();
    makePack(wsRoot, ALPHA);
    writeDoc(
      wsRoot,
      "apps/de_comm.app.md",
      "---\nid: de_comm\ntitle: Comm module\nkind: module\nrepo: droneengage_comm\nstatus: active\n---\n## About\n\nThe message bus.\n",
    );
    writeDoc(
      wsRoot,
      "apps/de_tracker.app.md",
      "---\ntitle: Tracker\nkind: module\nstatus: active\n---\nFree text before any heading.\n\n## Notes\n\nTracks targets.\n",
    );
    // not matched by 'apps/*.app.md' — never a node
    writeDoc(wsRoot, "apps/notes.md", "---\ntitle: not an app\n---\n");

    const idx = await Index.load(plansDir);
    const comm = idx.get("de_comm")!;
    expect(comm).toBeDefined();
    expect(comm.pack).toBe("alpha");
    expect(fields(comm).type).toBe("app");
    expect(fields(comm).kind).toBe("module");
    expect(fields(comm).status).toBe("active");
    expect(fields(comm).title).toBe("Comm module");
    // the body lands as sections
    expect(comm.sections.map((s) => s.heading)).toEqual(["About"]);
    // an id the frontmatter omits derives from the file name
    const tracker = idx.get("de_tracker")!;
    expect(tracker).toBeDefined();
    expect(fields(tracker).type).toBe("app");
    // an absent status lands on the type's initial, not the pack default
    expect(fields(tracker).status).toBe("active");
    expect(tracker.sections.map((s) => s.heading)).toEqual(["Notes"]);
    // body text before the first `## ` heading is kept, not dropped
    expect(tracker.preamble).toContain("Free text before any heading.");
    // the non-matching file loads nothing
    expect([...idx.items.keys()].sort()).toEqual(["de_comm", "de_tracker"]);
    // document nodes are never claimable work
    expect(comm.ready).toBe(false);
  });

  it("a field outside the type's field set is a te validate finding and the node still loads", async () => {
    const { wsRoot, plansDir } = makeWorkspace();
    makePack(wsRoot, ALPHA);
    writeDoc(
      wsRoot,
      "apps/de_ai.app.md",
      "---\nid: de_ai\nkind: module\nbogus: yes\nstatus: active\n---\n",
    );

    const idx = await Index.load(plansDir);
    // the node loads — findings are reports, never refusals
    const node = idx.get("de_ai")!;
    expect(node).toBeDefined();
    expect(fields(node).bogus).toBe("yes");

    const findings = validate(idx, { webDir: null });
    const typeField = findings.filter((f) => f.item === "de_ai");
    // 'bogus' is outside the field set, required 'title' is missing —
    // the injected 'type'/'status'/list plumbing is never a finding
    expect(typeField.map((f) => f.kind).sort()).toEqual(["required_field", "type_field"]);
    expect(typeField.find((f) => f.kind === "type_field")!.message).toContain("'bogus'");
    expect(typeField.find((f) => f.kind === "required_field")!.message).toContain("'title'");
  });

  it("a file that fails to parse is an invalidFiles finding, not a load refusal", async () => {
    const { wsRoot, plansDir } = makeWorkspace();
    makePack(wsRoot, ALPHA);
    writeDoc(wsRoot, "apps/broken.app.md", "no frontmatter here\n");
    writeDoc(wsRoot, "apps/ok.app.md", "---\nid: ok\ntitle: Ok\nkind: tool\nstatus: active\n---\n");

    const idx = await Index.load(plansDir);
    expect(fields(idx.get("ok")!).type).toBe("app");
    expect([...idx.invalidFiles.keys()]).toHaveLength(1);
    expect([...idx.invalidFiles.values()][0]).toMatch(/frontmatter/);
    const findings = validate(idx, { webDir: null });
    expect(findings.some((f) => f.kind === "invalid_frontmatter")).toBe(true);
  });

  it("a pack with no files globs loads no document nodes", async () => {
    const { wsRoot, plansDir } = makeWorkspace();
    makePack(wsRoot, ALPHA.replace("    files: 'apps/*.app.md'\n", ""));
    writeDoc(wsRoot, "apps/de_comm.app.md", "---\nid: de_comm\ntitle: x\nkind: module\n---\n");

    const idx = await Index.load(plansDir);
    expect(idx.items.size).toBe(0);
    expect(idx.invalidFiles.size).toBe(0);
  });
});

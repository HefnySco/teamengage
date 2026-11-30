import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { Index } from "../src/core/index/index.js";
import {
  liveRecords,
  readRecords,
  sectionRecords,
  streamOfSection,
  streamSpec,
  stripTrailer,
} from "../src/core/files/records.js";
import { parseItemFile, parseDocFile } from "../src/core/files/markdown.js";

/**
 * TE-0452 (the TE-0439 kernel gap): a node carries its own pack's record
 * streams, not only the bound pack's. Append, section read, recordView and
 * supersede resolve the stream spec on the node's pack — the bound pack
 * stays the fallback for a stream the node's pack does not declare.
 * Fixture workspace: `packs: [teamengage, beta]` — beta's doc-file type
 * `thing` carries a `builds` section stream the bound pack never heard of.
 */

const BETA = `name: beta
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft], agent: [open, active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - id: thing
    claimable: false
    files: 'things/*.thing.md'
    statuses: [open]
    initial: open
    fields: [id, title, status]
    required: [id, title]
records:
  - {id: builds, storage: {kind: section, section: Builds}, fields: [artifact_hash, commit], note: "build facts on a thing node"}
transitions:
  - {action: open, from: [draft], to: open, by: any}
fields:
  id:     {kind: string}
  title:  {kind: string, optional: true}
  status: {kind: enum, values_ref: statuses, default: open}
`;

let home: string;
let root: string;
let plans: string;
let store: PlansStore;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

function item(id: string, body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n${body}`,
  );
}

function thingText(): string {
  return readFileSync(join(root, "things", "radio.thing.md"), "utf8");
}

function thingSection(heading: string): string {
  const file = join(root, "things", "radio.thing.md");
  const doc = parseDocFile(readFileSync(file, "utf8"), file);
  return doc.sections.find((s) => s.heading === heading)?.body ?? "";
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-rps-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, beta]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  mkdirSync(join(root, "packs", "beta"), { recursive: true });
  writeFileSync(join(root, "packs", "beta", "pack.yaml"), BETA);

  // one node of the second pack — a `thing` doc file under the task folder
  mkdirSync(join(root, "things"), { recursive: true });
  writeFileSync(
    join(root, "things", "radio.thing.md"),
    "---\nid: THING-1\ntitle: radio thing\nstatus: open\n---\n\nthe thing\n",
  );
  item("WS-0001");

  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock("2026-12-01T10:00:00Z");
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("record streams resolve on the node's own pack (TE-0452)", () => {
  it("the index stamps the doc node's pack and the spec resolves on it — bound pack as fallback", async () => {
    const index = await Index.load(plans);
    const it = index.get("THING-1")!;
    expect(it.pack).toBe("beta");
    const beta = index.packOf(it)!;
    // the node's own pack declares the stream
    expect(streamSpec("builds", beta)?.storage?.section).toBe("Builds");
    expect(streamOfSection("Builds", beta)?.id).toBe("builds");
    // the bound pack alone knows nothing of it — the old resolution's answer
    expect(streamSpec("builds")).toBeUndefined();
    expect(streamOfSection("Builds")).toBeUndefined();
    // a stream the node's pack does not declare falls back to the bound pack
    expect(streamOfSection("Log", beta)?.id).toBe("log");
  });

  it("an append lands through the declared stream — the line carries a record trailer", async () => {
    await store.annotate("THING-1", {
      heading: "Builds",
      lines: ["- artifact_hash abc123 — built on rpi5"],
      actor: { kind: "agent", session: "a@test#0001", machine: "test" },
    });
    const body = thingText();
    // the pack's stream resolved → the kernel append path stamped the record;
    // a bound-pack resolution would have appended a plain line with no trailer
    expect(body).toMatch(/## Builds\n- artifact_hash abc123 — built on rpi5 <!-- te:rec /);
  });

  it("a section read returns the record under the pack's stream id", async () => {
    const index = await Index.load(plans);
    const it = index.get("THING-1")!;
    const beta = index.packOf(it);
    const recs = sectionRecords(it.sections, "THING-1", beta);
    expect(recs.some((r) => r.stream === "builds" && r.body.includes("abc123"))).toBe(true);
    expect(readRecords("builds", thingSection("Builds"), "THING-1", beta).length).toBe(1);
    // the bound-pack vocabulary still parses the node's kernel streams
    expect(streamOfSection("Log", beta)?.id).toBe("log");
  });

  it("a supersede resolves the pack's stream and marks the record", async () => {
    const s = sessions.hello("corr");
    await ops.supersede("THING-1", s, {
      stream: "builds",
      line: "abc123",
      correct: "def456",
      reason: "rebuilt",
    });
    const body = thingSection("Builds");
    expect(stripTrailer(body)).toContain('- supersedes "abc123" → def456 — rebuilt (corr@test#');
    const index = await Index.load(plans);
    const beta = index.packOf(index.get("THING-1")!);
    const recs = liveRecords("builds", body, "THING-1", beta);
    const orig = recs.find((r) => r.body.includes("abc123") && !r.fields.correction);
    expect(orig?.fields.superseded).toBe(true);
    expect(orig?.fields.live).toBe("def456");
  });

  it("why <id> <stream> resolves the pack's stream spec", async () => {
    const { lines } = await ops.why("THING-1", "builds");
    expect(lines.some((l) => l.includes("def456"))).toBe(true);
  });

  it("a node of the bound pack resolves exactly as before", async () => {
    const index = await Index.load(plans);
    const it = index.get("WS-0001")!;
    expect(index.packOf(it)?.name).toBe("teamengage");
    expect(streamOfSection("Log", index.packOf(it))?.id).toBe("log");
    expect(streamSpec("builds", index.packOf(it))).toBeUndefined();
    const doc = parseItemFile(
      readFileSync(join(plans, "items", "WS", "WS-0001.md"), "utf8"),
      join(plans, "items", "WS", "WS-0001.md"),
    );
    expect(sectionRecords(doc.sections, "WS-0001", index.packOf(it)).length).toBe(0);
  });
});

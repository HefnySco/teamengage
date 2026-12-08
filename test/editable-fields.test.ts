import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { WorkspaceOps as WorkspaceOpsT } from "../src/daemon/api/ops.js";
import { setCmd } from "../src/cli/commands/actions.js";
import { whyCmd } from "../src/cli/commands/read.js";
import { daemonApi } from "../src/cli/client.js";

/**
 * TE-0658: a pack type's `editable:` list — the loader refuses names
 * outside the type's fields and the identity/review set; the
 * POST /api/items/<id>/fields route sets them in one write with one
 * Log line; `te set` is the CLI face and `te why` resolves the writer.
 *
 * The fixture is the shipped teamengage pack plus node_fields and an
 * `editable:` list on `task`; TE_PACK_PATH binds it before the model
 * modules load (same pattern as reverse-links.test.ts).
 */

const here = dirname(fileURLToPath(import.meta.url));

function item(plansDir: string, id: string, type: string, title: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plansDir, "items", prefix), { recursive: true });
  writeFileSync(
    join(plansDir, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${title}\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n`,
  );
}

let home: string;
let plansDir: string;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOpsT;
let ctx: DaemonCtx;
let daemon: { close: () => Promise<void> };
interface FixturePack {
  name: string;
  node_fields?: Record<string, unknown>;
  types: { id: string; fields?: string[]; editable?: string[] }[];
  [key: string]: unknown;
}
let packRaw: FixturePack;
let packPath: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-fields-"));
  const root = join(home, "ws");
  plansDir = join(root, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  mkdirSync(join(root, "packs", "fixture"), { recursive: true });
  writeFileSync(join(plansDir, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [fixture]\n");

  const shipped = join(here, "..", "src", "packs", "teamengage", "pack.yaml");
  packRaw = YAML.parse(readFileSync(shipped, "utf8")) as FixturePack;
  packRaw.name = "fixture";
  packRaw.node_fields = {
    ...(packRaw.node_fields ?? {}),
    due: { kind: "date", optional: true },
    prio: { kind: "enum", values: ["low", "high"], optional: true },
    note: { kind: "string", optional: true },
    buddy: { kind: "ref", optional: true },
    tags: { kind: "array", items: "string", optional: true },
  };
  for (const t of packRaw.types) {
    if (t.id === "task") {
      t.fields = [...(t.fields ?? []), "due", "prio", "note", "buddy", "tags"];
      t.editable = ["due", "prio", "note", "buddy", "tags"];
    }
  }
  packPath = join(root, "packs", "fixture", "pack.yaml");
  writeFileSync(packPath, YAML.stringify(packRaw));
  mkdirSync(join(root, "packs", "fixture", "screens"), { recursive: true });
  copyFileSync(
    join(here, "..", "src", "packs", "teamengage", "screens", "plans.js"),
    join(root, "packs", "fixture", "screens", "plans.js"),
  );

  item(plansDir, "WS-0001", "task", "editable target");
  item(plansDir, "WS-0002", "epic", "no editable list");
  item(plansDir, "WS-0003", "task", "ref target");

  execFileSync("git", ["init", "-b", "main"], { cwd: plansDir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plansDir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plansDir });
  execFileSync("git", ["add", "-A"], { cwd: plansDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plansDir });

  process.env.TE_PACK_PATH = packPath;
  vi.resetModules();
  const [{ resolveWorkspace }, { PlansStore }, { SessionRegistry }, { WorkspaceOps }, { FakeClock }, { EventBus }, { registerApiRoutes }, { startDaemon }] =
    await Promise.all([
      import("../src/core/config/config.js"),
      import("../src/daemon/store/store.js"),
      import("../src/daemon/sessions/sessions.js"),
      import("../src/daemon/api/ops.js"),
      import("../src/core/clock/clock.js"),
      import("../src/daemon/api/events.js"),
      import("../src/daemon/api/api.js"),
      import("../src/daemon/server/server.js"),
    ]);
  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock("2026-12-08T00:00:00.000Z");
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  ctx = { home, machine: "test", workspaces: new Map([["ws", wsr]]), sessions, bus: new EventBus() };
  daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
}, 30_000);

afterAll(async () => {
  await daemon?.close();
  delete process.env.TE_PACK_PATH;
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

describe("pack loader editable: validation (TE-0658)", () => {
  it("refuses an editable name outside the type's fields and the identity/review set", async () => {
    const { validatePack } = await import("../src/core/pack/load.js");
    const bad = structuredClone(packRaw);
    for (const t of bad.types) if (t.id === "task") t.editable = ["bogus_field"];
    expect(() => validatePack(bad, packPath)).toThrow(/bogus_field/);
    for (const name of ["id", "status", "version", "created", "updated", "ai_review", "question", "submitted_model", "attempts"]) {
      const worse = structuredClone(packRaw);
      for (const t of worse.types) if (t.id === "task") t.editable = [name];
      expect(() => validatePack(worse, packPath)).toThrow(new RegExp(name));
    }
  });
});

describe("POST /api/items/<id>/fields (TE-0658)", () => {
  it("sets editable fields in one write and logs old → new on one Log line", async () => {
    const r = (await daemonApi("POST", "/api/items/WS-0001/fields", { due: "2026-12-20", prio: "high" }, home)) as {
      meta: Record<string, unknown>;
    };
    expect(r.meta.due).toBe("2026-12-20");
    expect(r.meta.prio).toBe("high");
    const file = readFileSync(join(plansDir, "items", "WS", "WS-0001.md"), "utf8");
    const logLines = file.split("\n").filter((l) => l.includes("human set"));
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toContain("due: (unset) → 2026-12-20");
    expect(logLines[0]).toContain("prio: (unset) → high");
  });

  it("refuses a non-editable field, a bad date, an out-of-list enum and a missing ref — each naming the field", async () => {
    await expect(daemonApi("POST", "/api/items/WS-0001/fields", { title: "x" }, home)).rejects.toThrow(/title/);
    await expect(daemonApi("POST", "/api/items/WS-0001/fields", { due: "not-a-date" }, home)).rejects.toThrow(/due/);
    await expect(daemonApi("POST", "/api/items/WS-0001/fields", { prio: "mid" }, home)).rejects.toThrow(/prio/);
    await expect(daemonApi("POST", "/api/items/WS-0001/fields", { buddy: "NOPE-9999" }, home)).rejects.toThrow(/buddy/);
    await expect(daemonApi("POST", "/api/items/WS-0001/fields", { due: "2026-12-21", bogus: 1 }, home)).rejects.toThrow(/bogus/);
  });

  it("a null clears an optional editable field; a ref to a real node lands", async () => {
    await daemonApi("POST", "/api/items/WS-0001/fields", { buddy: "WS-0003", tags: ["a", "b"], note: "hi" }, home);
    const meta = ops.item("WS-0001").meta as Record<string, unknown>;
    expect(meta.buddy).toBe("WS-0003");
    expect(meta.tags).toEqual(["a", "b"]);
    await daemonApi("POST", "/api/items/WS-0001/fields", { note: null }, home);
    expect((ops.item("WS-0001").meta as Record<string, unknown>).note).toBeUndefined();
    const file = readFileSync(join(plansDir, "items", "WS", "WS-0001.md"), "utf8");
    expect(file).toContain("note: hi → (cleared)");
  });

  it("a type with no editable list refuses and reports no editable_fields", async () => {
    await expect(daemonApi("POST", "/api/items/WS-0002/fields", { due: "2026-12-20" }, home)).rejects.toThrow(/editable/);
    const b = (await daemonApi("GET", "/api/items/WS-0002", undefined, home)) as { editable_fields: unknown[] };
    expect(b.editable_fields).toEqual([]);
    const b1 = (await daemonApi("GET", "/api/items/WS-0001", undefined, home)) as {
      editable_fields: { name: string; kind: string }[];
    };
    expect(b1.editable_fields.map((f) => f.name)).toEqual(["due", "prio", "note", "buddy", "tags"]);
    expect(b1.editable_fields.find((f) => f.name === "due")?.kind).toBe("date");
  });
});

describe("te set / te why (TE-0658)", () => {
  it("te set writes field=value pairs and --clear; te why names the writer", async () => {
    const orig = process.stdout.write;
    let out = "";
    process.stdout.write = ((chunk: unknown) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await setCmd(["WS-0001", "due=2026-12-25", "prio=low"], home)).toBe(0);
      expect(await setCmd(["WS-0001", "--clear", "note"], home)).toBe(0);
    } finally {
      process.stdout.write = orig;
    }
    expect(out).toContain("WS-0001 → set due, prio");
    const meta = ops.item("WS-0001").meta as Record<string, unknown>;
    expect(meta.due).toBe("2026-12-25");
    expect(meta.prio).toBe("low");

    const whyOut: string[] = [];
    const origErr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      // whyCmd prints through stdout — capture it the same way
      process.stdout.write = ((chunk: unknown) => {
        whyOut.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      expect(await whyCmd(["WS-0001", "due"], home)).toBe(0);
    } finally {
      process.stdout.write = orig;
      process.stderr.write = origErr;
    }
    expect(whyOut.join("")).toMatch(/human|set/i);
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { dismissCmd, remindCmd, snoozeCmd } from "../src/cli/commands/actions.js";
import { daemonApi } from "../src/cli/client.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { loadPack } from "../src/core/pack/index.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { PlansStore } from "../src/daemon/store/store.js";

const T0 = "2026-12-01T00:00:00.000Z";
const HOUR = 3_600_000;
const DAY = 86_400_000;
const here = dirname(fileURLToPath(import.meta.url));

interface AttentionRow {
  id: string;
  flag: string;
  field: string;
  date: string;
  type?: string;
  note?: string;
}

const item = (id: string, type = "task", status = "ready", extra = "") =>
  `---\nid: ${id}\ntype: ${type}\ntitle: ${id} reminder test\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string; err: string }> {
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  let text = "";
  let err = "";
  process.stdout.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), text, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

async function fixture() {
  delete process.env.TE_SESSION;
  const home = mkdtempSync(join(tmpdir(), "te-reminders-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\n");
  const writeItem = (id: string, type = "task", status = "ready", extra = ""): string => {
    const path = join(plans, "items", "WS", `${id}.md`);
    writeFileSync(path, item(id, type, status, extra));
    return path;
  };
  writeItem("WS-0001", "discussion");
  writeItem("WS-0002");
  writeItem("WS-0003");
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const sessions = new SessionRegistry("test", undefined, clock);
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions,
    bus: new EventBus(),
  };
  const daemon: DaemonHandle = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  return { home, plans, clock, store, daemon, writeItem };
}

const meta = (store: PlansStore, id: string) => store.idx.get(id)!.meta as Record<string, unknown>;

describe("te remind / snooze / dismiss (TE-0459)", () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => {
    fx = await fixture();
  }, 20_000);
  afterAll(async () => {
    await fx.daemon.close();
    rmSync(fx.home, { recursive: true, force: true });
  });

  const inbox = async (): Promise<AttentionRow[]> =>
    ((await daemonApi("GET", "/api/inbox", undefined, fx.home)) as { attention?: AttentionRow[] }).attention ?? [];

  it("the teamengage pack permits remind_at and remind_note on every node type", () => {
    const pack = loadPack();
    // TE-0646 / F1: remind_at is a kernel core field — it merges into
    // pack.fields at load, only the note stays a pack-owned node field
    expect(pack.fields.remind_at?.kind).toBe("date");
    expect(pack.fields.remind_at?.drives?.flags.remind_due).toEqual({ offset: "0d", attention: true });
    expect(pack.node_fields?.remind_note?.kind).toBe("string");
    for (const type of pack.types) {
      expect(type.fields ?? [], type.id).toContain("remind_at");
      expect(type.fields ?? [], type.id).toContain("remind_note");
    }
  });

  it("te remind writes one batched note on a discussion and two tasks; the due inbox shows one card per item", async () => {
    const out = await capture(() =>
      remindCmd(["WS-0001", "WS-0002", "WS-0003", "+1d", "--note", "read the discussion"], fx.home),
    );
    expect(out.err).toBe("");
    expect(out.code).toBe(0);
    const expected = new Date(Date.parse(T0) + DAY).toISOString();
    for (const id of ["WS-0001", "WS-0002", "WS-0003"]) {
      expect(meta(fx.store, id).remind_at).toBe(expected);
      expect(meta(fx.store, id).remind_note).toBe("read the discussion");
      expect(meta(fx.store, id).status).toBe("ready");
    }
    expect(await inbox()).toEqual([]);

    fx.clock.advance(DAY + 1);
    const rows = (await inbox()).filter((x) => x.flag === "remind_due" && x.id <= "WS-0003");
    expect(rows.map((x) => x.id)).toEqual(["WS-0001", "WS-0002", "WS-0003"]);
    expect(rows[0]).toMatchObject({ type: "discussion", note: "read the discussion", field: "remind_at", date: expected });
    expect(rows[1]).toMatchObject({ type: "task", note: "read the discussion", field: "remind_at", date: expected });
    expect(rows[2]).toMatchObject({ type: "task", note: "read the discussion", field: "remind_at", date: expected });
  });

  it("te snooze moves the date forward from now and the card leaves the inbox until the new date", async () => {
    await daemonApi("POST", "/api/items/WS-0002/remind", { when: "+1h", note: "keep this note" }, fx.home);
    fx.clock.advance(HOUR + 1);
    expect((await inbox()).some((x) => x.id === "WS-0002")).toBe(true);

    const before = fx.clock.now();
    const out = await capture(() => snoozeCmd(["WS-0002", "2h"], fx.home));
    expect(out.code).toBe(0);
    const snoozed = new Date(before + 2 * HOUR).toISOString();
    expect(meta(fx.store, "WS-0002").remind_at).toBe(snoozed);
    expect(meta(fx.store, "WS-0002").remind_note).toBe("keep this note");
    expect(out.text).toContain(`until ${snoozed}`);
    expect((await inbox()).some((x) => x.id === "WS-0002")).toBe(false);

    fx.clock.advance(2 * HOUR - 1);
    expect((await inbox()).some((x) => x.id === "WS-0002")).toBe(false);
    fx.clock.advance(2);
    const row = (await inbox()).find((x) => x.id === "WS-0002");
    expect(row).toMatchObject({ flag: "remind_due", note: "keep this note", date: snoozed });

    fx.clock.advance(7 * DAY);
    expect((await inbox()).find((x) => x.id === "WS-0002")).toMatchObject({ flag: "remind_due", date: snoozed });
    expect(meta(fx.store, "WS-0002").remind_at).toBe(snoozed);
  });

  it("te dismiss clears both fields and the card never returns", async () => {
    await daemonApi("POST", "/api/items/WS-0003/remind", { when: "+1h", note: "clear me" }, fx.home);
    fx.clock.advance(HOUR + 1);
    expect((await inbox()).some((x) => x.id === "WS-0003")).toBe(true);

    const out = await capture(() => dismissCmd(["WS-0003"], fx.home));
    expect(out.code).toBe(0);
    expect(out.text).toContain("reminder dismissed");
    expect(meta(fx.store, "WS-0003").remind_at).toBeUndefined();
    expect(meta(fx.store, "WS-0003").remind_note).toBeUndefined();

    fx.clock.advance(30 * DAY);
    expect((await inbox()).some((x) => x.id === "WS-0003")).toBe(false);
    const stored = readFileSync(join(fx.plans, "items", "WS", "WS-0003.md"), "utf8");
    expect(stored).not.toMatch(/^remind_at:/m);
    expect(stored).not.toMatch(/^remind_note:/m);
  });

  it("a reminder surfaces in every status except dropped and archived", async () => {
    const past = new Date(fx.clock.now() - 1_000).toISOString();
    const rows: Array<[string, string, string?]> = [
      ["WS-0101", "draft"],
      ["WS-0102", "ready"],
      ["WS-0103", "hold"],
      ["WS-0104", "in_progress"],
      ["WS-0105", "waiting"],
      ["WS-0106", "in_review"],
      ["WS-0107", "done"],
      ["WS-0108", "dropped"],
      ["WS-0109", "ready", "archived: true\n"],
    ];
    for (const [id, status, extra] of rows) {
      const path = fx.writeItem(id, "task", status, `remind_at: ${past}\nremind_note: status check\n${extra ?? ""}`);
      await fx.store.idx.upsertFile(path);
    }

    const visible = (await inbox()).filter((x) => x.id.startsWith("WS-01")).map((x) => x.id);
    expect(visible).toEqual(["WS-0101", "WS-0102", "WS-0103", "WS-0104", "WS-0105", "WS-0106", "WS-0107"]);
  });

  it("the web inbox reminder card renders the note and type and offers dismiss and snooze", () => {
    const app = readFileSync(join(here, "..", "web", "app.js"), "utf8");
    const start = app.indexOf("const Inbox = ");
    const end = app.indexOf("// ---- Board", start);
    const inboxSource = app.slice(start, end);
    expect(inboxSource).toContain('x.flag === "remind_due"');
    expect(inboxSource).toContain("x.note");
    expect(inboxSource).toContain("x.type");
    expect(inboxSource).toContain('act(x.id, "dismiss")');
    expect(inboxSource).toContain('act(x.id, "snooze", { period: period.trim() })');
    expect(inboxSource).toContain(">dismiss<");
    expect(inboxSource).toContain(">snooze<");
  });

  it("bad time input is refused at the CLI and the API", async () => {
    const bad = await capture(() => remindCmd(["WS-0001", "next week"], fx.home));
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("use an ISO datetime or +<period>");
    await expect(daemonApi("POST", "/api/items/WS-0001/remind", { when: "next week" }, fx.home)).rejects.toThrow(
      /ISO datetime or \+<period>/,
    );
    await expect(daemonApi("POST", "/api/items/WS-0001/snooze", { period: "0d" }, fx.home)).rejects.toThrow(
      /positive period/,
    );
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { foldersCmd } from "./folders.js";
import { PlansStore } from "../../daemon/store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { resolvePackPath } from "../../core/pack/load.js";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import { SessionRegistry } from "../../daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../../daemon/api/events.js";
import { registerApiRoutes } from "../../daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../../agent/http.js";

/** TE-0527 end-to-end fixture: the human CLI writes through the same daemon
 * API the agent query/capture/brief surface reads. */

let home: string;
let root: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

const item = (id: string) =>
  `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`;

async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: unknown) => (lines.push(String(s)), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: unknown) => (lines.push(String(s)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: lines.join("") };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

async function call(
  tool: string,
  token: string,
  args: Record<string, unknown> = {},
  id?: string,
): Promise<{ status: number; text: string }> {
  const r = await fetch(`${daemon.url}/agent/${tool}${id ? `/${id}` : ""}`, {
    method: "POST",
    headers: { [SESSION_HEADER]: token },
    body: JSON.stringify(args),
  });
  return { status: r.status, text: await r.text() };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-folders-cmd-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(root, "packs", "teamengage"), { recursive: true });
  const packText = readFileSync(resolvePackPath("teamengage"), "utf8").replace(
    /^(?:#[^\n]*\n)*folder_sets:\n(?:[ \t]+[^\n]*\n|\n)*/m,
    "",
  );
  writeFileSync(
    join(root, "packs", "teamengage", "pack.yaml"),
    `${packText}\nfolder_sets:\n  - id: work\n    accepts: [task, idea]\n  - id: discussion_folders\n    accepts: [discussion]\n    show: [ui]\n  - id: plan_folders\n    accepts: [epic]\n    show: [ui, docs]\n`,
  );
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "teamengage", "screens"), { recursive: true });
  copyFileSync(
    join(dirname(resolvePackPath("teamengage")), "screens", "plans.js"),
    join(root, "packs", "teamengage", "screens", "plans.js"),
  );
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\nresources:\n  self: { kind: git, path: . }\n",
  );
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002"));
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te folders and the folder-aware agent surface (TE-0527)", () => {
  it("mkdir, rename, multi-id mv and rm change the tree that list prints", async () => {
    const made = await captureOutput(() => foldersCmd(["mkdir", "work", "Inbox"], home));
    expect(made.code).toBe(0);
    const inbox = /^folder (f-[a-z0-9]{10}) "Inbox"/m.exec(made.text)![1];

    const childMake = await captureOutput(() => foldersCmd(["mkdir", "work", "Soon", "--in", inbox], home));
    expect(childMake.code).toBe(0);
    const child = /^folder (f-[a-z0-9]{10}) "Soon"/m.exec(childMake.text)![1];

    const moved = await captureOutput(() => foldersCmd(["mv", "WS-0001", "ws-0002", "--to", inbox], home));
    expect(moved.code).toBe(0);
    expect(moved.text).toContain(`moved WS-0001 → ${inbox}`);
    expect(moved.text).toContain(`moved WS-0002 → ${inbox}`);

    const renamed = await captureOutput(() => foldersCmd(["rename", inbox, "Triaged"], home));
    expect(renamed.code).toBe(0);

    const listed = await captureOutput(() => foldersCmd(["list", "work"], home));
    expect(listed.code).toBe(0);
    expect(listed.text).toContain(`${inbox} Triaged`);
    expect(listed.text).toContain(`${child} Soon`);
    expect(listed.text).toContain('WS-0001 "WS-0001"');
    expect(listed.text).toContain('WS-0002 "WS-0002"');

    const folderMoved = await captureOutput(() => foldersCmd(["mv", child, "--to", "root"], home));
    expect(folderMoved.code).toBe(0);
    const treeBeforeRm = await captureOutput(() => foldersCmd(["list", "work", "--json"], home));
    const parsed = JSON.parse(treeBeforeRm.text) as {
      sets: Array<{ folders: Array<{ id: string; parent?: string }> }>;
    };
    expect(parsed.sets[0].folders.find((f) => f.id === child)?.parent).toBeUndefined();

    const removed = await captureOutput(() => foldersCmd(["rm", child], home));
    expect(removed.code).toBe(0);
    const after = await captureOutput(() => foldersCmd(["list", "work"], home));
    expect(after.text).not.toContain(`${child} Soon`);

    const itemPath = ctx.workspaces.get("ws")!.store.idx.get("WS-0001")!.path;
    const text = readFileSync(join(plans, itemPath), "utf8");
    expect(text).toContain(`move set=teamengage:work folder=${inbox}`);
    expect(text).toMatch(/te:rec \S+ human test /);
  }, 30_000);

  it("query understands folder, subtree, set and unfiled filters", async () => {
    const hello = await call("hello", "", { agent: "folder-reader" });
    expect(hello.status).toBe(200);
    const token = /^token (\S+)/m.exec(hello.text)![1];

    const list = await captureOutput(() => foldersCmd(["list", "work", "--json"], home));
    const tree = JSON.parse(list.text) as {
      sets: Array<{ folders: Array<{ id: string; name: string }> }>;
    };
    const inbox = tree.sets[0].folders.find((f) => f.name === "Triaged")!.id;
    const childMake = await captureOutput(() => foldersCmd(["mkdir", "work", "Later", "--in", inbox], home));
    const child = /^folder (f-[a-z0-9]{10}) "Later"/m.exec(childMake.text)![1];
    await captureOutput(() => foldersCmd(["mv", "WS-0001", "--to", child], home));

    const direct = await call("query", token, { folder: inbox });
    expect(direct.status).toBe(200);
    expect(direct.text).toContain("WS-0002");
    expect(direct.text).not.toContain("WS-0001");

    const subtree = await call("query", token, { folder: inbox.toUpperCase(), sub: true });
    expect(subtree.status).toBe(200);
    expect(subtree.text).toContain("WS-0001");
    expect(subtree.text).toContain("WS-0002");

    await captureOutput(() => foldersCmd(["mv", "WS-0002", "--to", "root"], home));
    const unfiled = await call("query", token, { set: "work", unfiled: true });
    expect(unfiled.status).toBe(200);
    expect(unfiled.text).toContain("WS-0002");
    expect(unfiled.text).not.toContain("WS-0001");

    const api = await fetch(`${daemon.url}/api/items?folder=${inbox}&sub=true`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(api.status).toBe(200);
    const rows = (await api.json()) as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toContain("WS-0001");

    const bad = await call("query", token, { sub: true });
    expect(bad.text).toContain("sub=true needs folder");
  }, 30_000);

  it("capture files the new discussion in the create write, search narrows by folder, and brief prints no folder line", async () => {
    const hello = await call("hello", "", { agent: "folder-writer" });
    const token = /^token (\S+)/m.exec(hello.text)![1];

    const notesMake = await call("mkdir", token, { set: "DISCUSSION_FOLDERS", name: "Chats" });
    expect(notesMake.status).toBe(200);
    const notesFolder = /^folder (f-[a-z0-9]{10}) "Chats"/m.exec(notesMake.text)![1];
    const workList = await captureOutput(() => foldersCmd(["list", "work", "--json"], home));
    const workTree = JSON.parse(workList.text) as {
      sets: Array<{ folders: Array<{ id: string; name: string }> }>;
    };
    const inbox = workTree.sets[0].folders.find((f) => f.name === "Triaged")!.id;

    const wrongSet = await call("capture", token, {
      title: "Wrong folder chat",
      transcript_text: "user: wrong?\nassistant: refused\n",
      folder: inbox,
    });
    expect(wrongSet.text).toContain("not 'teamengage:discussion_folders'");

    const captured = await call("capture", token, {
      title: "Folder filing chat",
      summary: "folderneedle lives in this saved chat",
      transcript_text: "user: where?\nassistant: in the notes folder\n",
      folder: notesFolder,
    });
    expect(captured.status).toBe(200);
    const disc = /captured (\S+)/.exec(captured.text)![1];
    const stored = ctx.workspaces.get("ws")!.store.idx.get(disc)!;
    expect(stored.filing).toEqual({ set: "teamengage:discussion_folders", folder: notesFolder });
    const discText = readFileSync(join(plans, stored.path), "utf8");
    expect(discText).toContain(`move set=teamengage:discussion_folders folder=${notesFolder}`);

    const inNotes = await call("query", token, { folder: notesFolder });
    expect(inNotes.text).toContain(disc);

    const proposed = await call("propose", token, {
      items: [{ type: "task", title: "Folder proposed task", domains: ["test"], folder: inbox }],
    });
    expect(proposed.status).toBe(200);
    const proposedId = /proposed (WS-\d+)/.exec(proposed.text)![1];
    expect(ctx.workspaces.get("ws")!.store.idx.get(proposedId)?.filing).toEqual({
      set: "teamengage:work",
      folder: inbox,
    });

    const searchAll = await call("search", token, { text: "folderneedle" });
    expect(searchAll.text).toContain(disc);
    const searchNotes = await call("search", token, { text: "folderneedle", folder: notesFolder });
    expect(searchNotes.text).toContain(disc);
    const searchWork = await call("search", token, { text: "folderneedle", folder: inbox });
    expect(searchWork.text).not.toContain(disc);

    const brief = await call("brief", token, {}, "WS-0001");
    expect(brief.status).toBe(200);
    expect(brief.text).not.toMatch(/^folder:/im);
  }, 30_000);

  it("TE-0530: --md prints a docs tree, renders live folder references and writes nothing", async () => {
    const hello = await call("hello", "", { agent: "folder-docs" });
    const token = /^token (\S+)/m.exec(hello.text)![1];

    const rootMake = await captureOutput(() => foldersCmd(["mkdir", "plan_folders", "Plans"], home));
    expect(rootMake.code).toBe(0);
    const rootFolder = /^folder (f-[a-z0-9]{10}) "Plans"/m.exec(rootMake.text)![1];
    const childMake = await captureOutput(() => foldersCmd(["mkdir", "plan_folders", "Current", "--in", rootFolder], home));
    expect(childMake.code).toBe(0);
    const childFolder = /^folder (f-[a-z0-9]{10}) "Current"/m.exec(childMake.text)![1];

    const inFolder = await call("propose", token, {
      items: [{
        type: "epic",
        title: `Doc tree folder:${childFolder}`,
        domains: ["test"],
        folder: childFolder,
      }],
    });
    expect(inFolder.status).toBe(200);
    const inFolderId = /proposed (WS-\d+)/.exec(inFolder.text)![1];
    const atRoot = await call("propose", token, {
      items: [{ type: "epic", title: "Doc root epic", domains: ["test"] }],
    });
    expect(atRoot.status).toBe(200);
    const atRootId = /proposed (WS-\d+)/.exec(atRoot.text)![1];

    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: plans, encoding: "utf8" });
    const statusBefore = execFileSync("git", ["status", "--porcelain"], { cwd: plans, encoding: "utf8" });
    const md = await captureOutput(() => foldersCmd(["--md", "plan_folders"], home));
    expect(md.code).toBe(0);
    expect(md.text).toContain("# teamengage:plan_folders");
    expect(md.text).toContain("## Plans/Current");
    expect(md.text).toContain(`- ${atRootId} — Doc root epic`);
    expect(md.text).toContain(`- ${inFolderId} — Doc tree [Plans/Current](folder:${childFolder})`);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: plans, encoding: "utf8" })).toBe(headBefore);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: plans, encoding: "utf8" })).toBe(statusBefore);

    const refused = await captureOutput(() => foldersCmd(["--md", "discussion_folders"], home));
    expect(refused.code).toBe(2);
    expect(refused.text).toContain("does not list docs in show");

    const renamed = await captureOutput(() => foldersCmd(["rename", rootFolder, "Renamed Plans"], home));
    expect(renamed.code).toBe(0);
    const afterRename = await captureOutput(() => foldersCmd(["--md", "plan_folders"], home));
    expect(afterRename.code).toBe(0);
    expect(afterRename.text).toContain("## Renamed Plans/Current");
    expect(afterRename.text).toContain(`[Renamed Plans/Current](folder:${childFolder})`);
    expect(afterRename.text).not.toContain("[Plans/Current]");
  }, 30_000);
});

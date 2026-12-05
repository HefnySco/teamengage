import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PlansStore } from "./store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { resolvePackPath } from "../../core/pack/load.js";
import { FOLDER_ID_RE } from "../../core/index/folders.js";
import { validate } from "../../core/validate/validate.js";
import { Index } from "../../core/index/index.js";
import { moveRecordText } from "../../core/files/records.js";
import type { Actor } from "../../core/state/machine.js";

const actor: Actor = { kind: "agent", session: "agent@test#aa01", machine: "test" };

let home: string;
let root: string;
let plans: string;
let store: PlansStore;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-folders-home-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(root, "packs", "teamengage"), { recursive: true });
  // TE-0528: the shipped pack now declares its own folder_sets — drop them
  // so this fixture's sets stay the only ones (a type may sit in one set)
  const packText = readFileSync(resolvePackPath("teamengage"), "utf8").replace(
    /^(?:#[^\n]*\n)*folder_sets:\n(?:[ \t]+[^\n]*\n|\n)*/m,
    "",
  );
  writeFileSync(
    join(root, "packs", "teamengage", "pack.yaml"),
    `${packText}\nfolder_sets:\n  - id: work\n    accepts: [task, idea]\n    fields:\n      color: {kind: color}\n      order: {kind: order}\n    show: [ui, docs]\n  - id: notes\n    accepts: [discussion]\n    show: [docs]\n`,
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
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("folder tree store operations (TE-0526)", () => {
  it("creates accepted items filed at the set root", async () => {
    const created = await store.createItems([{ type: "task", title: "foldered task" }], actor);
    const item = store.idx.get(created.ids[0])!;
    expect(item.filing).toEqual({ set: "teamengage:work" });
    const text = readFileSync(join(plans, item.path), "utf8");
    expect(text).toContain("## Moves");
    expect(text).toContain("move set=teamengage:work folder=root");
  });

  it("creates, renames and moves folders with stable ids and sibling-name rules", async () => {
    const inbox = await store.createFolder("work", "Inbox", actor, { fields: { color: "red", order: 1 } });
    expect(inbox.id).toMatch(FOLDER_ID_RE);
    const child = await store.createFolder("teamengage:work", "Soon", actor, { parent: inbox.id });
    expect(child.parent).toBe(inbox.id);
    await expect(store.createFolder("work", "inbox", actor)).rejects.toThrow(/already exists/);
    const renamed = await store.renameFolder(child.id, "Later", actor);
    expect(renamed.id).toBe(child.id);
    const moved = await store.moveFolder(renamed.id, undefined, actor);
    expect(moved.parent).toBeUndefined();
    expect(store.idx.folders.get(child.id)?.node.name).toBe("Later");
  });

  it("refuses cross-set moves and cycles", async () => {
    const a = await store.createFolder("work", "Tree A", actor);
    const b = await store.createFolder("work", "Tree B", actor, { parent: a.id });
    const note = await store.createFolder("notes", "Note root", actor);
    await expect(store.moveFolder(b.id, note.id, actor)).rejects.toThrow(/another folder set/);
    await expect(store.moveFolder(a.id, b.id, actor)).rejects.toThrow(/cycle/);
  });

  it("files an item in a folder and refuses a folder of the wrong set", async () => {
    const created = await store.createItems([{ type: "task", title: "file me" }], actor);
    const id = created.ids[0];
    const folder = await store.createFolder("work", "Filed here", actor);
    const meta = await store.fileItem(id, folder.id, actor, "test move");
    expect(meta.version).toBe(2);
    expect(store.idx.get(id)?.filing).toEqual({ set: "teamengage:work", folder: folder.id, reason: "test move" });
    const note = await store.createFolder("notes", "Wrong set", actor);
    await expect(store.fileItem(id, note.id, actor)).rejects.toThrow(/not 'teamengage:work'/);
  });

  it("type change refiles at the new type's set root and appends a move record", async () => {
    const created = await store.createItems([{ type: "task", title: "change type" }], actor);
    const id = created.ids[0];
    const folder = await store.createFolder("work", "Before type change", actor);
    await store.fileItem(id, folder.id, actor);
    const meta = await store.setItemType(id, "discussion", actor, "type changed");
    expect(meta.type).toBe("discussion");
    expect(store.idx.get(id)?.filing).toEqual({ set: "teamengage:notes", reason: "type changed" });
    const text = readFileSync(join(plans, store.idx.get(id)!.path), "utf8");
    expect(text).toContain("move set=teamengage:notes folder=root");
  });

  it("deleting a folder moves child folders and filed items to its parent, never items away", async () => {
    const created = await store.createItems([{ type: "task", title: "survives folder delete" }], actor);
    const id = created.ids[0];
    const parent = await store.createFolder("work", "Parent", actor);
    const child = await store.createFolder("work", "Child", actor, { parent: parent.id });
    const grandchild = await store.createFolder("work", "Grandchild", actor, { parent: child.id });
    await store.fileItem(id, child.id, actor);
    await store.deleteFolder(child.id, actor);
    expect(store.idx.folders.has(child.id)).toBe(false);
    expect(store.idx.folders.get(grandchild.id)?.node.parent).toBe(parent.id);
    expect(store.idx.get(id)?.filing).toEqual({ set: "teamengage:work", folder: parent.id, reason: `folder ${child.id} deleted` });
    expect(store.idx.get(id)).toBeDefined();
  });


  it("validate reports missing folders and filings a set no longer accepts; load never fails", async () => {
    const created = await store.createItems([{ type: "task", title: "validate filing" }], actor);
    const id = created.ids[0];
    const folder = await store.createFolder("work", "Soon missing", actor);
    await store.fileItem(id, folder.id, actor);
    const folderPath = store.idx.folders.get(folder.id)!.path;
    unlinkSync(folderPath);
    store.idx.removeFolderFile(folderPath);
    let kinds = validate(store.idx).filter((x) => x.item === id).map((x) => x.kind);
    expect(kinds).toContain("missing_folder");

    const item = store.idx.get(id)!;
    const file = join(plans, item.path);
    const badLine = moveRecordText(new Date().toISOString(), actor.session, { set: "teamengage:notes" });
    writeFileSync(file, readFileSync(file, "utf8").replace("## Moves\n", `## Moves\n${badLine}\n`));
    await store.idx.upsertFile(file);
    kinds = validate(store.idx).filter((x) => x.item === id).map((x) => x.kind);
    expect(kinds).toContain("bad_filing");
    await expect(Index.load(plans)).resolves.toBeDefined();
  });

});

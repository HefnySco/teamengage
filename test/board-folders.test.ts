import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// The board is a work queue like the inbox: it does not carry the folder
// sidebar, folder filtering, per-card move selection, or drag filing. Folder
// screens (plans, ideas, discussions) keep those controls. jsdom is not a
// dependency, so these are source checks like page-refresh.test.ts.
const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "../web/app.js"), "utf8");
const boardView = readFileSync(join(here, "../web/views/board.js"), "utf8");

const block = (src: string, name: string) => {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`${name} not found`);
  const rest = src.slice(start);
  const end = rest.slice(1).search(/\n(?:const [A-Z][A-Za-z]*|function [a-zA-Z])/);
  return end < 0 ? rest : rest.slice(0, end + 1);
};

describe("board folders: the board matches the inbox and carries no folder controls", () => {
  it("the folder sidebar shell does not mount on #/board", () => {
    expect(app).toContain('const withFolders = ["plans", "ideas", "discussions"].includes(pageName)');
    expect(app).not.toContain('["board", "plans", "ideas", "discussions"]');
  });

  it("the board neither reads nor applies folder filters", () => {
    const board = block(app, "Board");
    expect(board).not.toContain("useFolders()");
    expect(board).not.toContain("useFolderFilter()");
    expect(board).not.toContain("itemInFolderFilter(");
    expect(board).not.toContain("reloadFolders");
  });

  it("board cards carry no move checkbox or drag payload", () => {
    const card = block(app, "BoardCard");
    expect(card).not.toContain("<${FolderItemCheck}");
    expect(card).not.toContain("folderDragProps(");
  });

  it("the generic board view carries no folder filtering or clear chip", () => {
    for (const marker of ["useFolders", "useFolderFilter", "itemInFolderFilter", "clearFolderFilter", "folderActive"]) {
      expect(boardView, marker).not.toContain(marker);
    }
  });
});

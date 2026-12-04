import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderPathMap, folderRefsInText, renderFolderRefsMarkdown } from "../src/core/files/folder-refs.js";
import { Index } from "../src/core/index/index.js";
import { validate } from "../src/core/validate/validate.js";
// web/markdown.js is a plain ES module (no types) — vitest imports it as-is
import { folderRefResolverFromSets, markdownToHtml, setFolderRefResolver } from "../web/markdown.js";

const nodes = [
  { id: "f-root000001", name: "Plans" },
  { id: "f-child00001", name: "Current", parent: "f-root000001" },
];

afterEach(() => {
  setFolderRefResolver(undefined);
  rmSync(join(tmpdir(), "te-folder-refs"), { recursive: true, force: true });
});

describe("folder references in markdown (TE-0530)", () => {
  it("extracts references, normalizes case and ignores code", () => {
    expect(folderRefsInText("see Folder:F-CHILD00001 and folder:f-child00001")).toEqual(["f-child00001"]);
    expect(folderRefsInText("`folder:f-child00001`\n```\nfolder:f-root000001\n```\nfolder:f-root000001")).toEqual([
      "f-root000001",
    ]);
  });

  it("renders the current path as a markdown link while the id stays stable", () => {
    const first = renderFolderRefsMarkdown("see folder:f-child00001", nodes);
    expect(first).toBe("see [Plans/Current](folder:f-child00001)");
    const renamed = nodes.map((n) => (n.id === "f-root000001" ? { ...n, name: "Renamed" } : n));
    expect(renderFolderRefsMarkdown("see folder:f-child00001", renamed)).toBe(
      "see [Renamed/Current](folder:f-child00001)",
    );
    expect(folderPathMap(renamed).get("f-child00001")).toBe("Renamed/Current");
  });

  it("web markdown renders the current path as a folder link", () => {
    setFolderRefResolver(folderRefResolverFromSets([{ key: "teamengage:plan_folders", folders: nodes }]));
    const html = markdownToHtml("see folder:f-child00001");
    expect(html).toContain('href="#/folder/f-child00001"');
    expect(html).toContain(">Plans/Current</a>");

    const renamed = nodes.map((n) => (n.id === "f-root000001" ? { ...n, name: "Renamed" } : n));
    setFolderRefResolver(folderRefResolverFromSets([{ key: "teamengage:plan_folders", folders: renamed }]));
    const after = markdownToHtml("see folder:f-child00001");
    expect(after).toContain(">Renamed/Current</a>");
    expect(after).not.toContain(">Plans/Current</a>");
  });

  it("web markdown leaves a missing folder reference as text", () => {
    setFolderRefResolver(folderRefResolverFromSets([{ key: "teamengage:plan_folders", folders: nodes }]));
    const html = markdownToHtml("see folder:f-missing000");
    expect(html).toContain("folder:f-missing000");
    expect(html).not.toContain('href="#/folder/f-missing000"');
  });
});

function writeItem(plans: string, id: string, extra = "", body = "## Summary\nx\n", title = id) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${title}\nstatus: ready\nversion: 1\n${extra}---\n${body}`,
  );
}

async function missingFolderMessages(plans: string): Promise<string[]> {
  const idx = await Index.load(plans);
  return validate(idx, { webDir: null })
    .filter((f) => f.kind === "missing_folder")
    .map((f) => f.message);
}

describe("te validate folder-reference findings (TE-0530)", () => {
  it("reports a reference to a missing folder in item text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "te-folder-refs"));
    const plans = join(dir, ".teamengage");
    mkdirSync(plans, { recursive: true });
    writeItem(plans, "GL-0001", "", "## Summary\nx\n", "title folder:f-missing000");
    const messages = await missingFolderMessages(plans);
    expect(messages).toContain("GL-0001 references missing folder f-missing000");
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads overlay source text and accepts a reference while the folder exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "te-folder-refs"));
    const plans = join(dir, ".teamengage");
    mkdirSync(join(dir, "tasks"), { recursive: true });
    mkdirSync(join(plans, "folders", "teamengage", "plan_folders"), { recursive: true });
    writeItem(plans, "GL-0001", "source: tasks/GL-0001.md\n");
    writeFileSync(join(dir, "tasks", "GL-0001.md"), "# task\n\nsee folder:f-child00001\n");
    writeFileSync(
      join(plans, "folders", "teamengage", "plan_folders", "f-child00001.yaml"),
      "id: f-child00001\nname: Current\npack: teamengage\nset: plan_folders\nfields: {}\n",
    );

    expect(await missingFolderMessages(plans)).toEqual([]);
    rmSync(join(plans, "folders", "teamengage", "plan_folders", "f-child00001.yaml"));
    expect(await missingFolderMessages(plans)).toContain("GL-0001 references missing folder f-child00001");
    rmSync(dir, { recursive: true, force: true });
  });
});

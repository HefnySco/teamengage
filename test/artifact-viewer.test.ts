import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { h, render } from "preact";
import { useEffect, useState } from "preact/hooks";
import htm from "htm";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  cpSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { loadPack } from "../src/core/pack/load.js";
import { artifactViewer, setPackData } from "../web/pack.js";
import { UI_STRINGS } from "../web/i18n.js";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";

/**
 * TE-0851 — artifact viewer resolution. A fixture pack declares
 * `viewers:` (external drawdb for diagrams, an external spec renderer
 * for yaml, an mcp spec renderer scoped to task nodes, a native image
 * viewer); the served spec feeds the web pack store and
 * artifactViewer picks native → external → mcp → file with the link's
 * `viewers` preference first. No kernel or web code names a product —
 * the declarations are the whole mechanism.
 */

const REPO = process.cwd();

// TE-0876 — app.js draws the board when imported, so the mounted pane test
// evaluates only the real ArtInteractivePane declaration and gives it the
// same htm/preact, hook and network surface app.js gives it. The component
// itself, not a copied snapshot, renders into the tiny fake DOM.
const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;
const html = htm.bind(h);
const tick = () => new Promise((r) => setTimeout(r, 60));
const settle = async () => {
  await tick();
  await tick();
};
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));

type ApprovalState = { approved?: boolean; sha256?: string; [key: string]: unknown };
type ApiFn = (path: string) => Promise<ApprovalState>;
type PostFn = (path: string, body: Record<string, unknown>) => Promise<ApprovalState>;
type InteractivePaneComponent = (props: { a: { path: string; caption?: string } }) => unknown;

const interactivePane = (api: ApiFn, post: PostFn): InteractivePaneComponent => {
  const js = readFileSync(join(REPO, "web", "app.js"), "utf8");
  const start = js.indexOf("const ArtInteractivePane");
  const end = js.indexOf("const ArtViewer", start);
  if (start < 0 || end < 0) throw new Error("ArtInteractivePane declaration not found");
  const factory = new Function(
    "useState",
    "useEffect",
    "api",
    "post",
    "html",
    "tk",
    "artInteractiveUrl",
    `${js.slice(start, end)}; return ArtInteractivePane;`,
  ) as (...args: unknown[]) => InteractivePaneComponent;
  return factory(
    useState,
    useEffect,
    api,
    post,
    html,
    (key: string) => key,
    (path: string) => `/artifact?path=${encodeURIComponent(path)}&mode=interactive`,
  );
};

// the fixture pack: the shipped teamengage pack plus a viewers list —
// loaded through the real pack pipeline, served like /api/pack serves it
let fixtureSpec: Record<string, unknown>;
let plainSpec: Record<string, unknown>;
let home: string;

const servedSpec = (pack: Record<string, unknown>) => {
  const { statusIds: _s, terminal: _t, dir: _d, ...spec } = pack;
  return spec;
};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-artview-"));
  const dir = join(home, "packs", "fixture");
  mkdirSync(dir, { recursive: true });
  const shipped = YAML.parse(
    readFileSync(join(REPO, "src", "packs", "teamengage", "pack.yaml"), "utf8"),
  ) as Record<string, unknown>;
  const withViewers = structuredClone(shipped);
  withViewers.viewers = [
    // '.DrawIO' exercises the extension normalization (dot + case)
    { id: "drawdb", kind: "external", tool: "drawdb", extensions: [".DrawIO", "dio"] },
    { id: "spec-tool", kind: "external", tool: "openapi-renderer", extensions: ["yaml", "yml"] },
    {
      id: "spec-render",
      kind: "mcp",
      server: "swagger",
      tool: "render",
      types: ["task"],
      extensions: ["yaml", "yml"],
    },
    { id: "board-img", kind: "native", extensions: ["png", "jpg"] },
    { id: "prototype", kind: "interactive", extensions: ["html"] },
  ];
  writeFileSync(join(dir, "pack.yaml"), YAML.stringify(withViewers));
  // pack views name screen modules — the fixture folder must carry them
  cpSync(join(REPO, "src", "packs", "teamengage", "screens"), join(dir, "screens"), {
    recursive: true,
  });
  const packPath = join(dir, "pack.yaml");
  fixtureSpec = servedSpec(loadPack(packPath, "fixture") as unknown as Record<string, unknown>);
  plainSpec = servedSpec(loadPack(join(REPO, "src", "packs", "teamengage", "pack.yaml")) as unknown as Record<string, unknown>);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

const useFixture = () =>
  setPackData({ primary: "fixture", packs: { fixture: fixtureSpec }, kernel: { finding_states: [] } });
const usePlain = () => {
  const noViewers = structuredClone(plainSpec);
  delete noViewers.viewers;
  setPackData({ primary: "teamengage", packs: { teamengage: noViewers }, kernel: { finding_states: [] } });
};
const useShipped = () =>
  setPackData({ primary: "teamengage", packs: { teamengage: plainSpec }, kernel: { finding_states: [] } });

describe("artifactViewer — pack-declared viewers (TE-0851)", () => {
  it("a fixture pack changes the preferred viewer — no product name in kernel or web", () => {
    useFixture();
    const target = artifactViewer({ path: "docs/arch.drawio", viewers: ["drawdb"] });
    expect(target.kind).toBe("external");
    expect(target.viewer?.id).toBe("drawdb");
    expect(target.viewer?.tool).toBe("drawdb");
    // the mechanism is generic: neither the resolver nor the pane names
    // a product — the pack's declarations carry every name
    for (const f of ["web/pack.js", "web/app.js", "src/core/pack/schema.ts", "src/core/pack/load.ts"]) {
      const src = readFileSync(join(REPO, f), "utf8");
      expect(src, f).not.toMatch(/drawdb|swagger|openapi-renderer/);
    }
  });

  it("the link's viewers preference wins over the kind chain, case-insensitively", () => {
    useFixture();
    // yaml on a task is covered by external spec-tool AND mcp spec-render —
    // the chain alone would pick external; the link's preference picks mcp
    const art = { path: "specs/api.yaml" };
    expect(artifactViewer(art, "task").kind).toBe("external");
    const preferred = artifactViewer({ ...art, viewers: ["SPEC-RENDER"] }, "task");
    expect(preferred.kind).toBe("mcp");
    expect(preferred.viewer?.server).toBe("swagger");
    expect(preferred.viewer?.tool).toBe("render");
  });

  it("an undeclared or non-covering preference falls back to the kind chain", () => {
    useFixture();
    // 'nope' is not declared; 'board-img' does not cover yaml — the chain
    // answers external spec-tool either way
    for (const viewers of [["nope"], ["board-img"], ["nope", "board-img"]]) {
      const target = artifactViewer({ path: "specs/api.yaml", viewers }, "task");
      expect(target.kind).toBe("external");
      expect(target.viewer?.id).toBe("spec-tool");
    }
  });

  it("a types-scoped viewer matches only its declared node types", () => {
    useFixture();
    const art = { path: "specs/api.yaml", viewers: ["spec-render"] };
    expect(artifactViewer(art, "task").kind).toBe("mcp");
    // 'bug' is a declared type the viewer does not cover — the preference
    // misses and the chain picks the unscoped external viewer
    expect(artifactViewer(art, "bug").kind).toBe("external");
    // no type context at all — same miss
    expect(artifactViewer(art).kind).toBe("external");
  });

  it("a supported image still opens with the native preview", () => {
    useFixture();
    const target = artifactViewer({ path: "shots/screen.PNG" });
    expect(target.kind).toBe("native");
    expect(target.viewer?.id).toBe("board-img");
    // an extension no declaration covers and the built-in preview knows
    expect(artifactViewer({ path: "notes/todo.md" }).kind).toBe("native");
    expect(artifactViewer({ path: "notes/todo.md" }).viewer).toBeUndefined();
  });

  it("an unknown format leaves a usable file reference — nothing launches", () => {
    useFixture();
    for (const path of ["data/blob.xyz", "README", "archive.tar.gz"]) {
      const target = artifactViewer({ path });
      expect(target.kind).toBe("file");
      expect(target.viewer).toBeUndefined();
    }
  });

  it("an interactive declaration covers html and the link preference may name it", () => {
    useFixture();
    const target = artifactViewer({ path: "ui/prototype.html" });
    expect(target.kind).toBe("interactive");
    expect(target.viewer?.id).toBe("prototype");
    const preferred = artifactViewer({ path: "ui/prototype.html", viewers: ["PROTOTYPE"] }, "task");
    expect(preferred.kind).toBe("interactive");
    expect(preferred.viewer?.id).toBe("prototype");
  });

  it("the interactive pane carries Run, approval state, the sandbox and both languages (TE-0876)", () => {
    const js = readFileSync(join(REPO, "web", "app.js"), "utf8");
    for (const marker of [
      "/api/artifacts/approval",
      "mode=interactive",
      "art-interactive",
      "artInteractiveRun",
      "artInteractiveSafety",
      "artInteractiveApproval",
      "allow-scripts allow-forms",
    ]) {
      expect(js).toContain(marker);
    }
    expect(js).toMatch(/<\$\{ArtInteractivePane\}\s+key=\$\{a\.path\}\s+a=\$\{a\}\s*\/>/);
    const pane = js.slice(js.indexOf("const ArtInteractivePane"), js.indexOf("const ArtViewer"));
    const run = pane.slice(pane.indexOf("const run"), pane.indexOf("if (running)"));
    const refreshAt = run.indexOf("s = await api(`/api/artifacts/approval");
    const approveAt = run.indexOf("post(\"/api/artifacts/approval\"");
    expect(refreshAt).toBeGreaterThanOrEqual(0);
    expect(approveAt).toBeGreaterThanOrEqual(0);
    expect(refreshAt).toBeLessThan(approveAt);
    const css = readFileSync(join(REPO, "web", "teamengage.css"), "utf8");
    expect(css).toContain(".art-interactive");
    for (const key of [
      "artInteractiveRun",
      "artInteractiveSafety",
      "artInteractiveApproval",
      "artInteractiveApproved",
      "artInteractiveNotApproved",
      "artInteractiveFirstRun",
      "artInteractiveChanged",
    ]) {
      expect(UI_STRINGS[key]?.en, key).toBeTruthy();
      expect(UI_STRINGS[key]?.ar, key).toBeTruthy();
    }
    expect(UI_STRINGS.artInteractiveSafety.en).toContain("navigate this frame to an external address");
    expect(UI_STRINGS.artInteractiveSafety.ar).toContain("عنوان خارجي");
  });

  it("a changed file version does not approve or run on the stale pane state", async () => {
    let current: ApprovalState = { approved: true, sha256: "sha-old" };
    const postCalls: { path: string; body: Record<string, unknown> }[] = [];
    const api: ApiFn = async () => ({ ...current });
    const post: PostFn = async (path, body) => {
      postCalls.push({ path, body });
      current = { ...current, approved: true };
      return { ...current };
    };
    const Pane = interactivePane(api, post);
    const host = new FakeElement("div", doc);
    render(
      h(Pane as never, { a: { path: "ui/prototype.html", caption: "Prototype" } }) as never,
      host as never,
    );
    await settle();
    const runButton = () => {
      const el = all(host).find((x) => x.localName === "button");
      if (!el) throw new Error("Run button not mounted");
      return el;
    };
    const frame = () => all(host).some((el) => el.localName === "iframe");
    expect(frame()).toBe(false);

    current = { approved: false, sha256: "sha-new" };
    runButton().fire("click");
    await settle();
    expect(postCalls).toHaveLength(0);
    expect(frame()).toBe(false);
    expect(host.textContent).toContain("artInteractiveChanged");

    runButton().fire("click");
    await settle();
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.body.sha256).toBe("sha-new");
    expect(frame()).toBe(true);
  });

  it("the shipped teamengage pack keeps htm and svg native while html is interactive", () => {
    useShipped();
    expect(artifactViewer({ path: "a.htm" }).kind).toBe("native");
    expect(artifactViewer({ path: "a.svg" }).kind).toBe("native");
    const target = artifactViewer({ path: "a.html" });
    expect(target.kind).toBe("interactive");
    expect(target.viewer?.id).toBe("interactive-html");
  });

  it("a pack with no viewers keeps the legacy behavior — native for everything", () => {
    usePlain();
    expect(artifactViewer({ path: "data/blob.xyz" })).toEqual({ kind: "native" });
    expect(artifactViewer({ path: "docs/arch.drawio", viewers: ["drawdb"] })).toEqual({
      kind: "native",
    });
    // html without an interactive declaration keeps the old native sandboxed preview
    expect(artifactViewer({ path: "ui/prototype.html" })).toEqual({ kind: "native" });
  });

  it("the external/mcp pane is display-only — no fetch, no launch, no upload", () => {
    // ArtRefPane renders the declaration and an open-file link; the only
    // URL it builds is the artifact file route the header already offers
    const src = readFileSync(join(REPO, "web", "app.js"), "utf8");
    const pane = src.slice(src.indexOf("const ArtRefPane"), src.indexOf("const ArtInteractivePane"));
    expect(pane).toContain("artViewerExternal");
    expect(pane).toContain("artViewerMcp");
    expect(pane).toContain("artViewerFile");
    expect(pane).toContain("artOpenFile");
    expect(pane).not.toContain("fetch(");
    expect(pane).not.toMatch(/XMLHttpRequest|WebSocket|window\.open|spawn|exec\(/);
  });
});

import { describe, expect, it } from "vitest";
// web/markdown.js is a plain ES module (no types) — vitest imports it as-is
import { inlineMarkdown, markdownToHtml } from "../web/markdown.js";

describe("cross-workspace item references in markdown (TE-0692)", () => {
  it("renders ws:ID as a root-relative link that switches workspace", () => {
    const html = markdownToHtml("see ironfield:IR-0004 for details");
    expect(html).toContain('href="/ui?ws=ironfield#/item/IR-0004"');
    expect(html).toContain(">ironfield:IR-0004</a>");
  });

  it("writes no host or port into the link", () => {
    const html = markdownToHtml("ironfield:IR-0004");
    expect(html).not.toMatch(/href="https?:\/\//);
    expect(html).not.toMatch(/href="\/\//);
    expect(html).not.toContain("127.0.0.1");
    expect(html).not.toContain("localhost");
  });

  it("keeps a bare id local", () => {
    const html = markdownToHtml("see IR-0004");
    expect(html).toContain('href="#/item/IR-0004"');
    expect(html).not.toContain("ws=");
  });

  it("still links when punctuation surrounds the reference", () => {
    for (const text of [
      'say "ironfield:IR-0004" now',
      "(ironfield:IR-0004)",
      "'ironfield:IR-0004'",
      "see ironfield:IR-0004.",
      "see ironfield:IR-0004, then IR-0005",
    ]) {
      expect(markdownToHtml(text)).toContain('href="/ui?ws=ironfield#/item/IR-0004"');
    }
  });

  it("renders both kinds side by side", () => {
    const html = markdownToHtml("compare ironfield:IR-0004 with IR-0005");
    expect(html).toContain('href="/ui?ws=ironfield#/item/IR-0004"');
    expect(html).toContain('href="#/item/IR-0005"');
  });

  it("inlineMarkdown applies the same cross-workspace rendering", () => {
    expect(inlineMarkdown("de_tasks:DE-0349")).toContain('href="/ui?ws=de_tasks#/item/DE-0349"');
    expect(inlineMarkdown("GL-0001")).toContain('href="#/item/GL-0001"');
  });

  it("leaves a bad workspace name as plain text — no local fallback", () => {
    for (const ref of ["IronField:IR-0004", "9ws:IR-0004", "ws!:IR-0004", "ws;:IR-0004", "ws::IR-0004"]) {
      const html = markdownToHtml(ref);
      expect(html).toContain(ref);
      expect(html).not.toContain("<a ");
    }
    // the escaped form of x":IR-0004 — &quot; must not leak into the ws token
    const quoted = markdownToHtml('x":IR-0004');
    expect(quoted).toContain("x&quot;:IR-0004");
    expect(quoted).not.toContain("<a ");
  });

  it("leaves a bad id shape as plain text — no local fallback", () => {
    for (const ref of ["ironfield:ir-0004", "ironfield:IR-4"]) {
      const html = markdownToHtml(ref);
      expect(html).toContain(ref);
      expect(html).not.toContain("<a ");
    }
  });
});

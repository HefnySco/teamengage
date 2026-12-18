import { describe, it, expect } from "vitest";
import { looksLikeJsonl, normalizeSpeakerLines, transcriptToMarkdown, foldReminderTurns } from "./transcript.js";

const CLAUDE_JSONL = [
  JSON.stringify({ type: "summary", summary: "Talk about gates" }),
  JSON.stringify({
    type: "user",
    timestamp: "2026-05-01T10:00:00Z",
    message: { role: "user", content: "what does the gate do?" },
  }),
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-05-01T10:00:01Z",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "It holds the mission until told to go." },
        { type: "tool_use", name: "Read", input: { file_path: "/x/gate.ts" } },
      ],
    },
  }),
  JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", content: "gate source here" }],
    },
  }),
].join("\n");

describe("looksLikeJsonl", () => {
  it("takes Claude Code exports, leaves plain text", () => {
    expect(looksLikeJsonl(CLAUDE_JSONL)).toBe(true);
    expect(looksLikeJsonl("user: hi\nassistant: hello\n")).toBe(false);
    expect(looksLikeJsonl("")).toBe(false);
  });
});

describe("transcriptToMarkdown", () => {
  it("converts JSONL to Markdown turns: user, assistant, short tool blocks", () => {
    const r = transcriptToMarkdown(CLAUDE_JSONL);
    expect(r.format).toBe("jsonl");
    expect(r.text).toContain("# Talk about gates");
    expect(r.text).toContain("## user — 2026-05-01T10:00:00Z\n\nwhat does the gate do?");
    expect(r.text).toContain("## assistant — 2026-05-01T10:00:01Z\n\nIt holds the mission");
    expect(r.text).toContain('### tool: Read — {"file_path":"/x/gate.ts"}');
    expect(r.text).toContain("### tool result — 16 chars");
  });

  it("a 1 MB tool result lands as a one-line summary; user and assistant text stays whole (TE-0181)", () => {
    const big = "x".repeat(1024 * 1024);
    const jsonl = [
      JSON.stringify({ type: "user", message: { role: "user", content: "first question" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "running the tool" },
            { type: "tool_use", name: "Bash", input: { command: "npm test", pad: "y".repeat(500) } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", content: big }] },
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "last question" } }),
    ].join("\n");
    const r = transcriptToMarkdown(jsonl);
    expect(r.text.length).toBeLessThan(10 * 1024);
    expect(r.text).toContain("first question");
    expect(r.text).toContain("running the tool");
    expect(r.text).toContain("last question");
    expect(r.text).toContain('### tool: Bash — {"command":"npm test"');
    expect(r.text).toContain(`### tool result — ${big.length} chars`);
    expect(r.text).not.toContain(big.slice(0, 100));
  });

  it("passes plain text and Markdown through unchanged", () => {
    const raw = "## user\n\nhi there\n\n## assistant\n\nhello\n";
    const r = transcriptToMarkdown(raw);
    expect(r.format).toBe("markdown");
    expect(r.text).toBe(raw);
  });

  it("folds <system-reminder> user text into ### blocks, not fake user turns", () => {
    const jsonl = [
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-14T10:31:16.443Z",
        message: { role: "user", content: "study these docs please" },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: '<system-reminder>\nCalled the Read tool with the following input: {"file_path":"/x/a.md"}\n</system-reminder>',
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `<system-reminder>\nResult of calling the Read tool:\n${"x".repeat(600)}\n</system-reminder>`,
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "<task-notification>\n<task-id>abc123</task-id>\n<status>failed</status>\n</task-notification>",
            },
          ],
        },
      }),
    ].join("\n");
    const r = transcriptToMarkdown(jsonl);
    expect((r.text.match(/^## user/gm) ?? []).length).toBe(1);
    expect(r.text).toContain("## user — 2026-11-14T10:31:16.443Z\n\nstudy these docs please");
    expect(r.text).toContain('### tool: Read — {"file_path":"/x/a.md"}');
    expect(r.text).toContain("### tool result — 600 chars");
    expect(r.text).toContain("### system\n\nCodebase and user instructions");
    expect(r.text).toContain("### system\n\n<task-id>abc123</task-id>");
  });

  it("keeps real words around a reminder in the same user text", () => {
    const jsonl = JSON.stringify({
      type: "user",
      timestamp: "2026-11-14T10:00:00Z",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "before\n<system-reminder>Result of calling the Bash tool:\nok\n</system-reminder>\nafter",
          },
        ],
      },
    });
    const r = transcriptToMarkdown(jsonl);
    expect(r.text).toContain("## user — 2026-11-14T10:00:00Z\n\nbefore");
    expect(r.text).toContain("### tool result — 2 chars");
    expect(r.text).toContain("## user\n\nafter");
  });
});

describe("foldReminderTurns", () => {
  it("refolds reminder-only ## user turns in a stored transcript", () => {
    const stored =
      "## user — 2026-11-14T10:31:16.443Z\n\nreal words\n\n" +
      '## user\n\n<system-reminder>\nCalled the Read tool with the following input: {"file_path":"/x"}\n</system-reminder>\n\n' +
      "## assistant\n\nok\n";
    const out = foldReminderTurns(stored);
    expect(out).toContain("## user — 2026-11-14T10:31:16.443Z\n\nreal words");
    expect(out).toContain('### tool: Read — {"file_path":"/x"}');
    expect(out).toContain("## assistant\n\nok");
    expect((out.match(/^## user/gm) ?? []).length).toBe(1);
  });

  it("does not split a turn on ## lines inside a reminder body", () => {
    const stored =
      "## user\n\n<system-reminder>\nContents of AGENTS.md:\n\n## Writing\n\nuse STE\n</system-reminder>\n\n## assistant\n\ndone\n";
    const out = foldReminderTurns(stored);
    expect(out).toContain("### system\n\nContents of AGENTS.md:\n\n## Writing\n\nuse STE");
    expect((out.match(/^## (user|assistant)/gm) ?? []).length).toBe(1); // only ## assistant
  });

  it("leaves text without reminders byte-identical", () => {
    const raw =
      "# Title\n\n## user — ts\n\nhi\n\n### tool result\n\nfolded\n\n## assistant\n\nyo\n";
    expect(foldReminderTurns(raw)).toBe(raw);
  });
});

describe("normalizeSpeakerLines", () => {
  it("turns pasted **name:** speaker lines into ## turn headers", () => {
    const raw = "**human:** do MP-0287\n\n**claude:** claimed it\n\n**human:** why?\n\n**assistant:** because";
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("## human\n\ndo MP-0287");
    expect(out).toContain("## assistant (claude)\n\nclaimed it");
    expect(out).toContain("## assistant\n\nbecause");
  });

  it("only converts at a blank-line start — bold prose stays prose", () => {
    const raw = "## human\n\nask\n\n## assistant\n\nfirst line\n**human:** not a turn, mid-paragraph\n\n**note:** not a speaker";
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("**human:** not a turn, mid-paragraph");
    expect(out).toContain("**note:** not a speaker");
    expect((out.match(/^## human/gm) ?? []).length).toBe(1);
  });

  it("leaves fenced code untouched", () => {
    const raw = "**human:** show me\n\n```\n**claude:** example inside code\n```\n";
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("```\n**claude:** example inside code\n```");
    expect((out.match(/^## /gm) ?? []).length).toBe(1);
  });

  it("TE-0828: plain name: speaker lines after a blank line become turn headers", () => {
    const raw =
      "human: the gate hangs\n\ndevin: it is a daemon restart\n\nuser: same thing\n\nassistant: ok\n\nagent: noted\n\nclaude: done";
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("## human\n\nthe gate hangs");
    expect(out).toContain("## assistant (devin)\n\nit is a daemon restart");
    expect(out).toContain("## human\n\nsame thing");
    expect(out).toContain("## assistant\n\nok");
    expect(out).toContain("## assistant (agent)\n\nnoted");
    expect(out).toContain("## assistant (claude)\n\ndone");
  });

  it("TE-0828: plain speaker lines mid-paragraph or inside a fence stay unchanged", () => {
    const raw = [
      "intro line",
      "human: mid-paragraph, stays prose",
      "",
      "```",
      "devin: inside a fence",
      "assistant: also inside",
      "```",
      "",
      "## Session flow",
      "",
      "docs",
    ].join("\n");
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("human: mid-paragraph, stays prose");
    expect(out).toContain("devin: inside a fence");
    expect(out).toContain("assistant: also inside");
    expect(out).toContain("## Session flow");
    expect((out.match(/^## /gm) ?? []).length).toBe(1);
  });

  it("TE-0828: legacy ## speaker headings fold to canonical turn heads", () => {
    const raw = [
      "## the human",
      "",
      "q1",
      "",
      "## claude",
      "",
      "a1",
      "",
      "## Devin",
      "",
      "a2",
      "",
      "## claude (claude-opus-5-5)",
      "",
      "a3",
      "",
      "## Turn 1 — assistant (devin, swe-2.1)",
      "",
      "a4",
      "",
      "## Turn 2 — the human",
      "",
      "q2",
    ].join("\n");
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("## human\n\nq1");
    expect(out).toContain("## assistant (claude)\n\na1");
    expect(out).toContain("## assistant (devin)\n\na2");
    expect(out).toContain("## assistant (claude-opus-5-5)\n\na3");
    expect(out).toContain("## assistant (devin, swe-2.1)\n\na4");
    expect(out).toContain("## human\n\nq2");
    expect(out).not.toContain("## the human");
    expect(out).not.toContain("## Turn");
  });

  it("TE-0828: unrelated ## headings and bare ## Turn N stay content", () => {
    const raw = [
      "## Session flow",
      "",
      "## Turn 1",
      "",
      "## Owner",
      "",
      "## Turn 3 — owner (answers)",
      "",
      "body",
    ].join("\n");
    const out = normalizeSpeakerLines(raw);
    expect(out).toBe(raw);
  });

  it("TE-0829: level-3 ### speaker headings fold to canonical turn heads", () => {
    const raw = [
      "# Title",
      "",
      "## Transcript",
      "",
      "### Human",
      "",
      "q1",
      "",
      "### Devin",
      "",
      "a1",
      "",
      "### User",
      "",
      "q2",
      "",
      "### Assistant",
      "",
      "a2",
      "",
      "### the human",
      "",
      "q3",
      "",
      "### tool: Bash — {\"command\":\"ls\"}",
      "",
      "### tool result — 12 chars",
      "",
      "### system",
      "",
      "plumbing stays",
      "",
      "### Notes",
      "",
      "a section that is not a speaker stays content",
      "",
      "```",
      "### Human",
      "inside a fence is not a turn",
      "```",
    ].join("\n");
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("## human\n\nq1");
    expect(out).toContain("## assistant (devin)\n\na1");
    expect(out).toContain("## user\n\nq2");
    expect(out).toContain("## assistant\n\na2");
    expect(out).toContain("## human\n\nq3");
    expect(out).toContain("### tool: Bash — {\"command\":\"ls\"}");
    expect(out).toContain("### tool result — 12 chars");
    expect(out).toContain("### system\n\nplumbing stays");
    expect(out).toContain("### Notes\n\na section that is not a speaker stays content");
    expect(out).toContain("```\n### Human\ninside a fence is not a turn\n```");
    // five turn heads + the "## Transcript" content heading
    expect((out.match(/^## /gm) ?? []).length).toBe(6);
  });

  it("TE-0829: plain speaker lines convert back-to-back with no blank line", () => {
    const raw = [
      "human: first question",
      "a wrapped body line",
      "human: second question",
      "devin: second answer",
      "claude: third answer",
      "user: third question",
    ].join("\n");
    const out = normalizeSpeakerLines(raw);
    expect(out).toBe(
      [
        "## human",
        "",
        "first question",
        "a wrapped body line",
        "## human",
        "",
        "second question",
        "## assistant (devin)",
        "",
        "second answer",
        "## assistant (claude)",
        "",
        "third answer",
        "## human",
        "",
        "third question",
      ].join("\n"),
    );
  });

  it("TE-0829: a speaker-looking line before any turn stays prose", () => {
    const raw = [
      "intro line",
      "human: mid-paragraph, stays prose",
      "devin: also prose",
      "",
      "real content",
    ].join("\n");
    const out = normalizeSpeakerLines(raw);
    expect(out).toBe(raw);
  });

  it("TE-0828: canonical ## user/## assistant and **name:** output stay unchanged", () => {
    const raw =
      "## user — 2026-01-01T00:00:00Z\n\nhi\n\n## assistant (devin)\n\nyo\n\n**human:** bold\n\n**claude:** reply";
    const out = normalizeSpeakerLines(raw);
    expect(out).toContain("## user — 2026-01-01T00:00:00Z\n\nhi");
    expect(out).toContain("## assistant (devin)\n\nyo");
    expect(out).toContain("## human\n\nbold");
    expect(out).toContain("## assistant (claude)\n\nreply");
  });
});

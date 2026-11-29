import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENTS_MD_LIMIT,
  AUTHORING_RULES,
  WRITING_RULES,
  agentsMdGlobalText,
  agentsMdText,
} from "../../core/files/template.js";
import { agentGuideSections } from "../../agent/http.js";
import {
  HELLO_RULES,
  LAYER_RULES,
  ROLE_RULES,
  SOLO_RULES,
  TIER_RULES,
} from "../../mcp/tools/read.js";
import { agentsMdCheckCmd, checkAgentsMdFiles } from "./agents-md.js";
import { Index } from "../../core/index/index.js";
import { validate } from "../../core/validate/validate.js";

/**
 * TE-0354: te agents-md prints one short text; the long sections live in the
 * rules topics; --global prints the IDE pointer; --check finds stale and
 * full copies without changing them; te validate flags a stale task-folder
 * AGENTS.md.
 */

const BASE = "http://127.0.0.1:4747";

/**
 * The text `te agents-md` printed before TE-0354 (the full protocol copy
 * AGENTS.md files still hold). The ${WRITING_RULES}/${AUTHORING_RULES}
 * placeholders resolve to the live rule blocks, as the old text did.
 */
const OLD_AGENTS_MD = `This workspace is coordinated by TeamEngage (tracking state lives in
.teamengage/). Read everything freely, but change state ONLY through
TeamEngage — never edit files under .teamengage/.

Plain HTTP (any agent with a shell): curl ${BASE}/agent
prints the full protocol with copy-paste curl examples. Or use the MCP
server "teamengage" if your IDE has it configured — same tools, same rules.

1. hello {agent: "<your-name>"}             — once per session (keep the token)
2. next                                      — pick from the returned ids
3. brief <id>                                — read targets, deps, decisions
4. claim <id>                                — then work only in returned paths
5. log <id> {note} / ask <id> {question}     — progress / blockers
6. submit <id> {commits, summary, tests?, walkthrough?, provides?} — hand
   to the human (summary: one STE line; tests auto-fills from te verify;
   walkthrough required on heavy tasks; what+how+notes fold into summary
   for one release)
You may NOT set ready/done and must never git push — the human decides.
Ask, don't guess.

Mail — the human can send you a message on an item you hold. GET
/agent/mail returns your queued messages (M-NN each) and marks them
delivered; answer EVERY message with ack <M-NN> {reply}. tell <id>
{text, relay} exists only to relay the human's words — called without
relay it is refused.

Reviewing (a second session, never the holder): query status=in_review lists
submissions; review <id> {verdict: ok|issues, summary, findings?, needs_human?}
records your verdict for the human — summary in STE saying
what you verified and why; findings is the numbered fix list; note and
report are accepted for one release and render inside it. needs_human marks
"ok, but the human should
decide" (never auto-accepted). issues is the one send-back path: a holder
live on this machine keeps the claim and fixes; a dead holder's claim goes
to ready (branch kept); a holder on another machine keeps its claim and the
item stays in_review for it. After 2 issues verdicts in a row the item
stays in review for the human. The holder pulls its own submission back
with withdraw <id> (claim kept). Accept/reject stay human-only.

A wrong record is never rewritten — supersede <id> {line, correct,
reason, stream?} appends a correction naming the old text; it stays
visible, marked superseded. stream defaults to evidence; a decision
takes its D-NNNN, a lesson the #domain.

${WRITING_RULES}

${AUTHORING_RULES}`;

/** Whitespace-insensitive compare — the topics wrap the same sentences. */
const flat = (s: string) => s.replace(/\s+/g, " ").trim();

describe("te agents-md", () => {
  it(`prints ${AGENTS_MD_LIMIT} characters or less`, () => {
    const text = agentsMdText(BASE);
    expect(text.length).toBeLessThanOrEqual(AGENTS_MD_LIMIT);
    expect(text).toContain(`${BASE}/agent`);
    expect(text).toContain("rules <topic> for the detail");
  });

  it("keeps every rule sentence of the old text in one rules topic", () => {
    const topics = [
      ...Object.values(agentGuideSections(BASE)),
      HELLO_RULES,
      TIER_RULES,
      ROLE_RULES,
      SOLO_RULES,
      LAYER_RULES,
    ].map(flat);
    const sentences = flat(OLD_AGENTS_MD)
      .split(/\.\s+/)
      .map((s) => s.replace(/\.+$/, "").trim())
      .filter((s) => s.length > 2);
    expect(sentences.length).toBeGreaterThan(20);
    for (const s of sentences) {
      expect(topics.some((t) => t.includes(s)), `sentence in no topic: «${s}»`).toBe(true);
    }
  });

  it("--global prints a three-line pointer that names the task folder", () => {
    const text = agentsMdGlobalText("/home/x/Tasks");
    expect(text.trim().split("\n")).toHaveLength(3);
    expect(text).toContain("/home/x/Tasks");
    expect(text).toContain("read /home/x/Tasks/AGENTS.md");
  });
});

describe("te agents-md --check", () => {
  let home: string;
  let root: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "te-agentsmd-"));
    root = join(home, "Tasks");
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "workspaces.yaml"),
      `workspaces:\n  ws:\n    root: ${root}\n`,
    );
  });

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("reports a full-copy rule file and changes nothing", () => {
    const globalFile = join(home, ".claude", "CLAUDE.md");
    const before = `# rules\n${OLD_AGENTS_MD}\n`;
    writeFileSync(globalFile, before);
    const findings = checkAgentsMdFiles(home, [root]);
    const hit = findings.find((f) => f.path === globalFile);
    expect(hit?.status).toBe("full-copy");
    expect(hit?.fix).toContain("te agents-md --global");
    expect(readFileSync(globalFile, "utf8")).toBe(before);
    expect(agentsMdCheckCmd(["--check"], home)).toBe(1);
  });

  it("reports a stale task-folder AGENTS.md but not a current one", () => {
    const agents = join(root, "AGENTS.md");
    writeFileSync(
      agents,
      `# TeamEngage agent protocol\nold text about curl http://127.0.0.1:4747/agent\n`,
    );
    let findings = checkAgentsMdFiles(home, [root]);
    expect(findings.find((f) => f.path === agents)?.status).toBe("stale");
    writeFileSync(agents, agentsMdText(BASE));
    findings = checkAgentsMdFiles(home, [root]);
    expect(findings.find((f) => f.path === agents)).toBeUndefined();
  });

  it("flags a protocol copy that differs from the te agents-md text", () => {
    const agents = join(root, "AGENTS.md");
    // the current mark but the wrong port — a marker-only check calls this current
    writeFileSync(agents, agentsMdText("http://127.0.0.1:9999"));
    const expected = agentsMdText(BASE);
    let findings = checkAgentsMdFiles(home, [root], expected);
    expect(findings.find((f) => f.path === agents)?.status).toBe("stale");
    writeFileSync(agents, agentsMdText(BASE));
    findings = checkAgentsMdFiles(home, [root], expected);
    expect(findings.find((f) => f.path === agents)).toBeUndefined();
  });

  it("the CLAUDE.md fix replaces only the protocol block", () => {
    const claude = join(root, "CLAUDE.md");
    writeFileSync(claude, `@AGENTS.md\n@BUG_TRIAGE.md\n${OLD_AGENTS_MD}\n`);
    const hit = checkAgentsMdFiles(home, [root]).find((f) => f.path === claude);
    expect(hit?.status).toBe("full-copy");
    expect(hit?.fix).toContain("keep the file's other lines");
    expect(hit?.fix).not.toContain(" > ");
  });
});

describe("te validate", () => {
  let dir: string;
  let plans: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "te-val-agentsmd-"));
    plans = join(dir, ".teamengage");
    mkdirSync(join(plans, "items"), { recursive: true });
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reports a task-folder AGENTS.md that differs from the agents-md output", async () => {
    const agents = join(dir, "AGENTS.md");
    writeFileSync(agents, `# TeamEngage agent protocol\n${OLD_AGENTS_MD}\n`);
    const idx = await Index.load(plans);
    const hits = validate(idx, { now: Date.now(), daemonHome: dir }).filter(
      (f) => f.kind === "agents_md",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain("te agents-md");
    writeFileSync(agents, agentsMdText(BASE));
    expect(
      validate(await Index.load(plans), { now: Date.now(), daemonHome: dir }).filter(
        (f) => f.kind === "agents_md",
      ),
    ).toHaveLength(0);
  });

  it("flags a copy that differs from the text the daemon's port prints", async () => {
    const agents = join(dir, "AGENTS.md");
    // daemon.json says the daemon prints the 9999 text — the file holds the
    // 4747 copy: a wrong port, so stale even though the mark is current
    writeFileSync(join(plans, "daemon.json"), JSON.stringify({ pid: 1, port: 9999, token: "t" }));
    writeFileSync(agents, agentsMdText(BASE));
    let hits = validate(await Index.load(plans), { now: Date.now(), daemonHome: dir }).filter(
      (f) => f.kind === "agents_md",
    );
    expect(hits).toHaveLength(1);
    writeFileSync(agents, agentsMdText("http://127.0.0.1:9999"));
    hits = validate(await Index.load(plans), { now: Date.now(), daemonHome: dir }).filter(
      (f) => f.kind === "agents_md",
    );
    expect(hits).toHaveLength(0);
    // an explicit expected text wins over the daemon.json read
    hits = validate(await Index.load(plans), {
      now: Date.now(),
      daemonHome: dir,
      agentsMdExpected: agentsMdText(BASE),
    }).filter((f) => f.kind === "agents_md");
    expect(hits).toHaveLength(1);
  });
});

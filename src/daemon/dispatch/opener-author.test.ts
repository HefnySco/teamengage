import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../core/clock/clock.js";
import { loadOpenerAuthor, submitOpenerText } from "../../core/skills/author.js";
import { OpenerAuthorRunner } from "./opener-author.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0825: the opener-skill author runner — spawn, prompt env, the
 * opener-skill.yaml ledger, the interval/failure gates and the human's
 * manual request. The agent API is a stub that answers hello/bye and
 * stores submissions through the real submitOpenerText; the endpoint's
 * own HTTP surface is covered in src/agent/http.test.ts.
 */

let base: string;
let seq = 0;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "te-opener-author-"));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(25);
  }
  expect(cond(), "condition met before the timeout").toBe(true);
}

interface Stub {
  server: Server;
  url: string;
  submissions: unknown[];
}

/** A minimal /agent stub: hello mints a token, opener-text stores through the real validator, bye closes. */
async function startStubAgent(
  plansDir: string,
  nowIso?: () => string,
  helloDelayMs = 0,
): Promise<Stub> {
  const submissions: unknown[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/agent/hello" && req.method === "POST") {
        const answer = () => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("token stub-token\nsession stub-session\n");
        };
        if (helloDelayMs > 0) setTimeout(answer, helloDelayMs);
        else answer();
        return;
      }
      if (req.url === "/agent/bye" && req.method === "POST") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("bye\n");
        return;
      }
      if (req.url === "/agent/opener-text" && req.method === "POST") {
        let parsed: unknown = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          /* the validator reports the shape problem */
        }
        submissions.push(parsed);
        void submitOpenerText(plansDir, parsed, {
          apps: [],
          allowed: ["ws", "te-ws"],
          signature: [],
          nowIso: nowIso?.() ?? new Date().toISOString(),
        }).then((r) => {
          res.writeHead(r.ok ? 200 : 400, { "content-type": "text/plain" });
          res.end(r.ok ? "ok\n" : `ERROR REFUSED: ${r.errors.join("; ")}\n`);
        });
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}`, submissions };
}

function makeHome(skillAuthor?: string, interval?: string): string {
  const home = join(base, `home-${seq++}`);
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  const run =
    `name: test\nrun:\n` +
    (skillAuthor ? `  skill_author: ${JSON.stringify(skillAuthor)}\n` : "") +
    (interval ? `  skill_author_interval: ${JSON.stringify(interval)}\n` : "");
  writeFileSync(join(home, ".teamengage", "machine.yaml"), run);
  return home;
}

function makeWsr(name = "ws"): { wsr: WorkspaceRuntime; plansDir: string; root: string } {
  const root = join(base, `root-${seq++}`);
  const plansDir = join(root, ".teamengage");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    `name: ${name}\nprefix: WS\nplans: .teamengage\npacks: [teamengage, apps, ops]\n`,
  );
  const clock = new FakeClock("2026-12-17T10:00:00.000Z");
  const wsr = {
    ws: { name, root, plansDir },
    store: { clock, idx: { items: new Map() } },
  } as unknown as WorkspaceRuntime;
  return { wsr, plansDir, root };
}

function makeRunner(
  home: string,
  wsr: WorkspaceRuntime,
  baseUrl: string | undefined,
  events: Array<{ kind: string; data: Record<string, unknown> }>,
  clock: FakeClock,
): OpenerAuthorRunner {
  return new OpenerAuthorRunner({
    wsr,
    home,
    clock,
    notify: (kind, data) => events.push({ kind, data }),
    baseUrl: () => baseUrl,
  });
}

const clockOf = (wsr: WorkspaceRuntime) => (wsr.store as unknown as { clock: FakeClock }).clock;

describe("OpenerAuthorRunner", () => {
  it("a configured command runs once on the first scan and stores the agent text", async () => {
    const { wsr, plansDir } = makeWsr();
    const stub = await startStubAgent(plansDir, () => clockOf(wsr).iso());
    try {
      const script = join(base, `agent-${seq++}.sh`);
      writeFileSync(
        script,
        `#!/usr/bin/env bash\ncurl -s -X POST "$TE_URL/agent/opener-text" -H "X-TE-Session: $TE_SESSION" -H 'content-type: application/json' -d '{"purpose":"Product work for ws.","triggers":"Use for /te-ws."}'\n`,
      );
      const home = makeHome(`bash ${script}`);
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const clock = clockOf(wsr);
      const runner = makeRunner(home, wsr, stub.url, events, clock);
      runner.tick();
      await waitFor(() => loadOpenerAuthor(plansDir).agent !== undefined);
      const file = loadOpenerAuthor(plansDir);
      expect(file.agent?.purpose).toBe("Product work for ws.");
      expect(file.last_run?.result).toBe("ok");
      expect(stub.submissions).toHaveLength(1);
      // the prompt reached the child through TE_PROMPT — the script ignores it,
      // but the env contract is what buildSpawnScript guarantees
      runner.stop();
    } finally {
      stub.server.close();
    }
  });

  it("with no run.skill_author the default text stays and one note tells the human", async () => {
    const { wsr, plansDir } = makeWsr();
    const stub = await startStubAgent(plansDir, () => clockOf(wsr).iso());
    try {
      const home = makeHome(); // no skill_author
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const runner = makeRunner(home, wsr, stub.url, events, clockOf(wsr));
      runner.tick();
      runner.tick();
      await sleep(100);
      const notes = events.filter((e) => e.kind === "skills");
      expect(notes).toHaveLength(1);
      expect(String(notes[0].data.message)).toContain("no run.skill_author");
      expect(loadOpenerAuthor(plansDir).agent).toBeUndefined();
      expect(stub.submissions).toHaveLength(0);
      runner.stop();
    } finally {
      stub.server.close();
    }
  });

  it("a failing command records an error run, keeps the old text and stops after the failure cap", async () => {
    const { wsr, plansDir } = makeWsr();
    const stub = await startStubAgent(plansDir, () => clockOf(wsr).iso());
    try {
      // first a good run so there is old text to keep
      const good = join(base, `good-${seq++}.sh`);
      writeFileSync(
        good,
        `#!/usr/bin/env bash\ncurl -s -X POST "$TE_URL/agent/opener-text" -H "X-TE-Session: $TE_SESSION" -H 'content-type: application/json' -d '{"purpose":"Kept purpose.","triggers":"Kept triggers."}'\n`,
      );
      let home = makeHome(`bash ${good}`, "1s");
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const clock = clockOf(wsr);
      let runner = makeRunner(home, wsr, stub.url, events, clock);
      runner.tick();
      await waitFor(() => loadOpenerAuthor(plansDir).agent !== undefined);
      runner.stop();

      // now the command fails — three failures stop the automatic runs
      const countFile = join(base, `count-${seq++}.txt`);
      writeFileSync(countFile, "0\n");
      const counting = join(base, `counting-${seq++}.sh`);
      writeFileSync(
        counting,
        `#!/usr/bin/env bash\necho x >> ${countFile}\nexit 3\n`,
      );
      home = makeHome(`bash ${counting}`, "1s");
      runner = makeRunner(home, wsr, stub.url, events, clock);
      // the file's last run was ok with the same signature — the first
      // failure comes through the human's manual request
      const first = runner.requestOpenerAuthor();
      expect(first.accepted).toBe(true);
      await waitFor(() => (loadOpenerAuthor(plansDir).failures ?? 0) === 1, 8000);
      for (let i = 1; i < 3; i++) {
        clock.advance(61_000); // past the runner's 60 s scan cadence
        runner.tick();
        await waitFor(() => (loadOpenerAuthor(plansDir).failures ?? 0) === i + 1, 8000);
      }
      const kept = loadOpenerAuthor(plansDir);
      expect(kept.agent?.purpose).toBe("Kept purpose.");
      expect(kept.failures).toBe(3);
      expect(kept.last_run?.result).toBe("error");
      // past the cap no further automatic run starts
      clock.advance(61_000);
      runner.tick();
      await sleep(300);
      expect(readFileSync(countFile, "utf8").trim().split("\n").filter((l) => l === "x")).toHaveLength(3);
      // a manual request still runs — the human's hand overrides the cap
      const again = runner.requestOpenerAuthor();
      expect(again.accepted).toBe(true);
      await waitFor(() => (loadOpenerAuthor(plansDir).failures ?? 0) === 4, 8000);
      runner.stop();
    } finally {
      stub.server.close();
    }
  });

  it("an App-set change makes the next scan due again", async () => {
    const { wsr, plansDir, root } = makeWsr();
    const stub = await startStubAgent(plansDir, () => clockOf(wsr).iso());
    try {
      const script = join(base, `agent2-${seq++}.sh`);
      writeFileSync(
        script,
        `#!/usr/bin/env bash\ncurl -s -X POST "$TE_URL/agent/opener-text" -H "X-TE-Session: $TE_SESSION" -H 'content-type: application/json' -d '{"purpose":"Product work for ws.","triggers":"Use for /te-ws."}'\n`,
      );
      const home = makeHome(`bash ${script}`, "1s");
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const clock = clockOf(wsr);
      const runner = makeRunner(home, wsr, stub.url, events, clock);
      runner.tick();
      await waitFor(() => loadOpenerAuthor(plansDir).agent !== undefined);
      const afterFirst = stub.submissions.length;
      // same signature, ok run — the next scan stays quiet
      clock.advance(61_000);
      runner.tick();
      await sleep(300);
      expect(stub.submissions).toHaveLength(afterFirst);
      // add an App document — the signature moves and a new run starts
      const appDir = join(root, "apps");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "de_one.app.md"),
        "---\nid: de_one\ntitle: One\nkind: module\n---\n\n## Notes\nx\n",
      );
      clock.advance(61_000);
      runner.tick();
      await waitFor(() => stub.submissions.length > afterFirst, 8000);
      runner.stop();
    } finally {
      stub.server.close();
    }
  });

  it("one manual request does not repeat on the fast ticks", async () => {
    const { wsr, plansDir } = makeWsr();
    const stub = await startStubAgent(plansDir, () => clockOf(wsr).iso());
    try {
      const countFile = join(base, `manual-count-${seq++}.txt`);
      writeFileSync(countFile, "");
      const counting = join(base, `manual-counting-${seq++}.sh`);
      writeFileSync(counting, `#!/usr/bin/env bash\necho x >> ${countFile}\nexit 3\n`);
      const home = makeHome(`bash ${counting}`, "1h");
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const clock = clockOf(wsr);
      const runner = makeRunner(home, wsr, stub.url, events, clock);
      const first = runner.requestOpenerAuthor();
      expect(first.accepted).toBe(true);
      await waitFor(() => (loadOpenerAuthor(plansDir).failures ?? 0) === 1, 8000);
      for (let i = 0; i < 9; i++) {
        clock.advance(10_000);
        runner.tick();
        await sleep(20);
      }
      const runs = readFileSync(countFile, "utf8").split("\n").filter((l) => l === "x");
      expect(runs).toHaveLength(1);
      runner.stop();
    } finally {
      stub.server.close();
    }
  });

  it("a second request during session setup is refused and ticks do not double-spawn", async () => {
    const { wsr, plansDir } = makeWsr();
    const stub = await startStubAgent(plansDir, () => clockOf(wsr).iso(), 150);
    try {
      const countFile = join(base, `busy-count-${seq++}.txt`);
      writeFileSync(countFile, "");
      const counting = join(base, `busy-counting-${seq++}.sh`);
      writeFileSync(counting, `#!/usr/bin/env bash\necho x >> ${countFile}\nexit 3\n`);
      const home = makeHome(`bash ${counting}`, "1h");
      const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
      const runner = makeRunner(home, wsr, stub.url, events, clockOf(wsr));
      const first = runner.requestOpenerAuthor();
      expect(first.accepted).toBe(true);
      const second = runner.requestOpenerAuthor();
      expect(second.accepted).toBe(false);
      expect(second.note).toContain("already in flight");
      runner.tick();
      await waitFor(() => (loadOpenerAuthor(plansDir).failures ?? 0) === 1, 8000);
      const runs = readFileSync(countFile, "utf8").split("\n").filter((l) => l === "x");
      expect(runs).toHaveLength(1);
      runner.stop();
    } finally {
      stub.server.close();
    }
  });

  it("requestOpenerAuthor reports the missing command instead of spawning", async () => {
    const { wsr } = makeWsr();
    const home = makeHome();
    const runner = makeRunner(home, wsr, undefined, [], clockOf(wsr));
    const res = runner.requestOpenerAuthor();
    expect(res.accepted).toBe(false);
    expect(res.note).toContain("run.skill_author");
    runner.stop();
  });
});

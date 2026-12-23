#!/usr/bin/env node
/**
 * test/e2e/run.ts — the A4 end-to-end run (TE-0264).
 *
 * `npm run test:e2e` sets TEAMENGAGE_HOME to a fresh scratch dir and runs
 * this file under `node --experimental-strip-types`. Called any other way
 * the guard refuses before anything starts — see harness.guardHome.
 *
 * Layout inside the scratch home: .teamengage/ is the daemon's te dir, ws/
 * is the generated fake workspace, remote.git is the bare sync target.
 * After every step the task files and the event log are compared with the
 * recorded snapshot under test/e2e/snapshots/ (TE_E2E_UPDATE=1 rewrites).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  Agent,
  captureState,
  diffFingerprints,
  fail,
  fingerprint,
  guardHome,
  isVolatileTePath,
  normalize,
  REPO_ROOT,
  snapshot,
  startDaemon,
  te,
  type DaemonProc,
} from "./harness.ts";

const home = guardHome();
const teDir = join(home, ".teamengage");
const ws = join(home, "ws");
const bare = join(home, "remote.git");
const transcript: string[] = [];
const rec = (s: string) => transcript.push(normalize(s, home) + "\n");

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) fail(`git ${args.join(" ")} in ${cwd}: ${r.stderr ?? r.stdout}`);
  return (r.stdout ?? "").trim();
}

function expect(cond: unknown, why: string): void {
  if (!cond) throw new Error(why);
}

async function main(): Promise<number> {
  const failures: string[] = [];
  let daemon: DaemonProc | undefined;
  let coder!: Agent;
  let reviewer!: Agent;
  const ids: string[] = [];
  let jobId = "";

  /** One scenario step: run it, then compare the workspace with its snapshot. */
  async function step(name: string, fn: () => Promise<void> | void): Promise<boolean> {
    process.stdout.write(`[e2e] ${name}\n`);
    try {
      await fn();
    } catch (e) {
      failures.push(`${name}: ${(e as Error).message}`);
      return false; // a failed action aborts — later steps depend on it
    }
    try {
      snapshot(name, captureState(ws, home));
    } catch (e) {
      failures.push(`${(e as Error).message}`);
    }
    if (process.env.E2E_DEBUG && ids[0]) {
      try {
        const f = readFileSync(join(ws, ".teamengage", "items", "FA", `${ids[0]}.md`), "utf8");
        const v = f.match(/^version: (\d+)$/m)?.[1];
        const u = f.match(/^updated: (.+)$/m)?.[1];
        process.stdout.write(`[dbg] ${name}: ${ids[0]} version=${v} updated=${u}\n`);
      } catch {
        /* item not written yet */
      }
    }
    return true;
  }

  // the real install — nothing under it may change while we run
  const realHome = join(homedir(), ".teamengage");
  const fpBefore = fingerprint(realHome);
  const daemonJsonBefore = existsSync(join(realHome, "daemon.json"))
    ? readFileSync(join(realHome, "daemon.json"), "utf8")
    : null;

  try {
    // ---- setup: fake workspace + registration + git + bare remote ----
    await step("00-setup", () => {
      const gen = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          join(REPO_ROOT, "scripts", "fake-workspace.ts"),
          "--out",
          ws,
          "--seed",
          "7",
          "--size",
          "small",
        ],
        { encoding: "utf8", windowsHide: true },
      );
      if (gen.status !== 0) fail(`fake-workspace generator failed:\n${gen.stdout}${gen.stderr}`);
      rec(`$ fake-workspace --out ws --seed 7 --size small\n${gen.stdout}`);

      // hold every timed sweep still — the run must not depend on where the
      // daemon's 60s auto-timer lands (fake claims/questions carry old,
      // fixed timestamps that a sweep would act on mid-run)
      const wsYaml = join(ws, ".teamengage", "workspace.yaml");
      writeFileSync(
        wsYaml,
        readFileSync(wsYaml, "utf8") +
          [
            "",
            "# e2e: keep the daemon's timed sweeps from firing mid-run",
            'auto_accept_after: "9999h"',
            'auto_release_after: "0"',
            'peer_answer_after: "9999h"',
          ].join("\n") +
          "\n",
      );

      // the workspace has already absorbed the fixed-steward bootstrap —
      // the daemon's creation path is covered elsewhere, and this scenario
      // stays about the work loop rather than the one-time sync warning
      const mandatesDir = join(ws, ".teamengage", "mandates");
      mkdirSync(mandatesDir, { recursive: true });
      const fixedSlots: Array<[string, string[]]> = [
        ["light", ["answer", "approve"]],
        ["full", ["answer", "approve", "accept"]],
        ["custom", ["answer"]],
      ];
      fixedSlots.forEach(([slot, powers], index) => {
        const id = `M-${String(index + 1).padStart(4, "0")}`;
        const at = "2026-01-01T00:00:00.000Z";
        writeFileSync(
          join(mandatesDir, `${id}.json`),
          `${JSON.stringify(
            {
              id,
              request: `fixed ${slot} steward`,
              scope: "",
              powers,
              fixed: slot,
              budget: {},
              stop: {},
              escalate: [],
              history: [],
              state: "active",
              runs: 0,
              cost: 0,
              created_by: { session: "daemon", machine: "e2e" },
              created_at: at,
              confirmed_at: at,
            },
            null,
            2,
          )}\n`,
        );
      });

      // the machine is pinned — job ids, event lines and claim files carry it
      mkdirSync(teDir, { recursive: true });
      writeFileSync(join(teDir, "machine.yaml"), "name: e2e\n");
      writeFileSync(join(teDir, "workspaces.yaml"), `workspaces:\n  fake_ws:\n    root: ${ws}\n`);

      git(ws, ["init", "-b", "main"]);
      git(ws, ["config", "user.email", "e2e@fake.local"]);
      git(ws, ["config", "user.name", "e2e"]);
      git(ws, ["add", "-A"]);
      git(ws, ["commit", "-m", "fake workspace baseline"]);
      execFileSync("git", ["init", "--bare", "-b", "main", bare], { windowsHide: true });
      git(ws, ["remote", "add", "origin", bare]);
      git(ws, ["push", "-u", "origin", "main"]);
      rec("$ git init + remote add origin remote.git + push -u origin main");
    });

    // ---- daemon up; agent sessions ----
    await step("01-daemon-hello", async () => {
      daemon = await startDaemon(home);
      expect(daemon.port !== 4747, `daemon took the real port 4747 — refusing to continue`);
      rec(`daemon up on ${daemon.url} (pid ${daemon.pid})`);
      const h1 = await Agent.hello(daemon.url, {
        agent: "e2e-coder",
        tier: "standard",
        model: "e2e-coder-model",
      });
      coder = h1.agent;
      rec(`$ POST /agent/hello {agent:e2e-coder}\n${h1.text}`);
      const h2 = await Agent.hello(daemon.url, {
        agent: "e2e-reviewer",
        role: "reviewer",
        model: "e2e-reviewer-model",
      });
      reviewer = h2.agent;
      rec(`$ POST /agent/hello {agent:e2e-reviewer}\n${h2.text}`);
    });

    // ---- propose two drafts, approve them over the CLI ----
    await step("02-propose", async () => {
      const r = await coder.call("propose", undefined, {
        items: [
          {
            type: "task",
            title: "Probe the flux relay boundary",
            project: "alpha",
            summary:
              "Drive the e2e loop on the fake workspace — invented test content, no real system.",
            acceptance: ["the loop step leaves the item in review"],
            touches: ["fake_repo: src/**"],
            domains: ["flux"],
            tier: "standard",
          },
          {
            type: "task",
            title: "Check the quanta buffer drain",
            project: "alpha",
            summary: "The reject path item — invented test content, no real system.",
            acceptance: ["a human reject sends it back to ready"],
            touches: ["fake_repo: src/**"],
            domains: ["quanta"],
            tier: "standard",
          },
        ],
      });
      expect(r.status === 200, `propose refused (HTTP ${r.status}): ${r.text}`);
      rec(`$ POST /agent/propose\n${r.text}`);
      for (const m of r.text.matchAll(/proposed (FA-\d+)/g)) ids.push(m[1]);
      expect(ids.length === 2, `propose returned ${ids.length} ids, expected 2`);
    });

    await step("03-approve", () => {
      const r = te(home, ["approve", ...ids, "--ws", "fake_ws"]);
      rec(`$ te approve ${ids.join(" ")} --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te approve exited ${r.code}: ${r.out}`);
      for (const id of ids) expect(r.out.includes(`${id} → ready`), `${id} not ready: ${r.out}`);
    });

    // ---- the work loop on the first item ----
    await step("04-claim", async () => {
      const r = await coder.call("claim", ids[0]);
      rec(`$ POST /agent/claim/${ids[0]}\n${r.text}`);
      expect(r.status === 200, `claim refused (HTTP ${r.status}): ${r.text}`);
      expect(r.text.startsWith(`claimed ${ids[0]}`), `claim output: ${r.text}`);
    });

    await step("05-log", async () => {
      const r = await coder.call("log", ids[0], { note: "harness probing the fake relay" });
      rec(`$ POST /agent/log/${ids[0]}\n${r.text}`);
      expect(r.status === 200, `log refused (HTTP ${r.status}): ${r.text}`);
    });

    // ---- the human's message channel: tell → mail → ack (TE-0285) ----
    await step("05b-tell-mail-ack", async () => {
      const t = te(home, ["tell", ids[0], "check the flux relay led", "--ws", "fake_ws"]);
      rec(`$ te tell ${ids[0]} "check the flux relay led" --ws fake_ws\n${t.out}`);
      expect(t.code === 0, `te tell exited ${t.code}: ${t.out}`);
      const mid = /^(M-\d+)/m.exec(t.out)?.[1] ?? "";
      expect(mid, `no message id in: ${t.out}`);

      const mail = await coder.call("mail");
      rec(`$ POST /agent/mail\n${mail.text}`);
      expect(mail.status === 200, `mail refused (HTTP ${mail.status}): ${mail.text}`);
      expect(mail.text.includes(mid), `mail misses ${mid}: ${mail.text}`);
      const mail2 = await coder.call("mail");
      expect(mail2.text.includes("no mail"), `second mail call: ${mail2.text}`);

      const ack = await coder.call("ack", mid, { reply: "led is green — continuing" });
      rec(`$ POST /agent/ack/${mid}\n${ack.text}`);
      expect(ack.status === 200, `ack refused (HTTP ${ack.status}): ${ack.text}`);
      expect(ack.text.startsWith(`acked ${mid}`), `ack output: ${ack.text}`);
    });

    await step("06-ask", async () => {
      const r = await coder.call("ask", ids[0], {
        question: "Run the fake relay check once or twice?",
        options: ["once", "twice"],
      });
      rec(`$ POST /agent/ask/${ids[0]}\n${r.text}`);
      expect(r.status === 200, `ask refused (HTTP ${r.status}): ${r.text}`);
    });

    await step("07-answer", () => {
      const r = te(home, ["answer", ids[0], "once", "--ws", "fake_ws"]);
      rec(`$ te answer ${ids[0]} once --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te answer exited ${r.code}: ${r.out}`);
    });

    await step("08-submit", async () => {
      const r = await coder.call("submit", ids[0], {
        summary: "the fake relay probe ran — the harness item went through the work loop",
        tests: "e2e step asserts",
      });
      rec(`$ POST /agent/submit/${ids[0]}\n${r.text}`);
      expect(r.status === 200, `submit refused (HTTP ${r.status}): ${r.text}`);
    });

    await step("09-review-issues", async () => {
      const r = await reviewer.call("review", ids[0], {
        verdict: "issues",
        summary:
          "The fake submission misses the drain assertion the acceptance asks for — it goes back for the fix.",
        findings: [
          {
            text: "Add the missing drain assertion to the fake check.",
            where: "the e2e scenario",
            severity: "must",
          },
        ],
        ask_human: {
          problem: "the submission misses one acceptance item",
          recommendation: "let the holder fix it and submit again",
          options: ["fix and resubmit", "accept anyway"],
        },
        lesson: { text: "none" },
      });
      rec(`$ POST /agent/review/${ids[0]} verdict=issues\n${r.text}`);
      expect(r.status === 200, `review refused (HTTP ${r.status}): ${r.text}`);
    });

    await step("10-fix-resubmit", async () => {
      const l = await coder.call("log", ids[0], { note: "added the drain assertion" });
      expect(l.status === 200, `log refused (HTTP ${l.status}): ${l.text}`);
      const r = await coder.call("submit", ids[0], {
        summary: "the fake relay probe ran — now with the drain assertion the review asked for",
        tests: "e2e step asserts",
        finding_states: [{ finding: 1, state: "done", reason: "assertion added" }],
        lesson: { text: "none" },
      });
      rec(`$ POST /agent/submit/${ids[0]} (resubmit)\n${r.text}`);
      expect(r.status === 200, `resubmit refused (HTTP ${r.status}): ${r.text}`);
    });

    await step("11-review-ok", async () => {
      const r = await reviewer.call("review", ids[0], {
        verdict: "ok",
        summary: "The drain assertion is in now — the loop's acceptance items pass.",
      });
      rec(`$ POST /agent/review/${ids[0]} verdict=ok\n${r.text}`);
      expect(r.status === 200, `review refused (HTTP ${r.status}): ${r.text}`);
    });

    await step("12-accept", () => {
      const r = te(home, ["accept", ids[0], "--ws", "fake_ws"]);
      rec(`$ te accept ${ids[0]} --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te accept exited ${r.code}: ${r.out}`);
      expect(r.out.includes(`${ids[0]} → done`), `${ids[0]} not done: ${r.out}`);
    });

    // ---- the second item: submit, then reject with --release ----
    await step("13-claim-submit-2", async () => {
      const c = await coder.call("claim", ids[1]);
      rec(`$ POST /agent/claim/${ids[1]}\n${c.text}`);
      expect(c.status === 200, `claim refused (HTTP ${c.status}): ${c.text}`);
      const r = await coder.call("submit", ids[1], {
        summary: "the quanta drain check ran — the reject path is exercised next",
      });
      rec(`$ POST /agent/submit/${ids[1]}\n${r.text}`);
      expect(r.status === 200, `submit refused (HTTP ${r.status}): ${r.text}`);
    });

    await step("14-reject-release", () => {
      const r = te(home, [
        "reject",
        ids[1],
        "the drain fix is wrong",
        "--release",
        "--ws",
        "fake_ws",
      ]);
      rec(`$ te reject ${ids[1]} "the drain fix is wrong" --release --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te reject exited ${r.code}: ${r.out}`);
    });

    // ---- housekeeping verbs over the CLI ----
    await step("15-hold", () => {
      const r = te(home, ["hold", "FB-0008", "the e2e run holds it", "--ws", "fake_ws"]);
      rec(`$ te hold FB-0008 "the e2e run holds it" --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te hold exited ${r.code}: ${r.out}`);
    });

    await step("16-drop", () => {
      const r = te(home, ["drop", "FB-0005", "superseded by the fake plan", "--ws", "fake_ws"]);
      rec(`$ te drop FB-0005 "superseded by the fake plan" --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te drop exited ${r.code}: ${r.out}`);
    });

    await step("17-archive", () => {
      const r = te(home, ["archive", ids[0], "--ws", "fake_ws"]);
      rec(`$ te archive ${ids[0]} --ws fake_ws\n${r.out}`);
      expect(r.code === 0, `te archive exited ${r.code}: ${r.out}`);
    });

    // ---- sync to the bare remote ----
    await step("18-sync", () => {
      const r = te(home, ["sync", "--ws", "fake_ws", "-m", "e2e sync"]);
      rec(`$ te sync --ws fake_ws -m "e2e sync"\n${r.out}`);
      expect(r.code === 0, `te sync exited ${r.code}: ${r.out}`);
      const remoteHead = git(bare, ["rev-parse", "refs/heads/main"]);
      const localHead = git(ws, ["rev-parse", "HEAD"]);
      expect(remoteHead === localHead, `remote main ${remoteHead} != local ${localHead}`);
      rec(`remote main now at ${remoteHead}`);
    });

    // ---- one ops job: agent start, CLI exec, CLI gate approve ----
    await step("19-ops-job", async () => {
      const s = await coder.call("ops_start", undefined, {
        playbook: "fake-update",
        workspace: "fake_ws",
      });
      rec(`$ POST /agent/ops_start {playbook:fake-update}\n${s.text}`);
      expect(s.status === 200, `ops_start refused (HTTP ${s.status}): ${s.text}`);
      jobId = /^started (\S+)/m.exec(s.text)?.[1] ?? "";
      expect(jobId, `no job id in: ${s.text}`);

      const ex = te(home, ["ops", "exec", jobId, "--ws", "fake_ws"]);
      rec(`$ te ops exec ${jobId} --ws fake_ws\n${ex.out}`);
      expect(ex.code === 2, `te ops exec expected 2 (waiting on gate), got ${ex.code}: ${ex.out}`);

      const ap = te(home, ["ops", "approve", jobId, "--ws", "fake_ws"]);
      rec(`$ te ops approve ${jobId} --ws fake_ws\n${ap.out}`);
      expect(ap.code === 0, `te ops approve exited ${ap.code}: ${ap.out}`);

      const st = te(home, ["ops", "status", jobId, "--ws", "fake_ws"]);
      rec(`$ te ops status ${jobId} --ws fake_ws\n${st.out}`);
      expect(st.out.includes("succeeded"), `job not succeeded: ${st.out}`);
    });

    // ---- the meta CLI verbs over the live daemon: wait, agents-md, help ----
    await step("20-meta-cli", () => {
      // seeded drafts/questions sit in the inbox — --any returns at once with them
      const w = te(home, ["wait", "--any", "--timeout", "30s", "--ws", "fake_ws"]);
      rec(`$ te wait --any --timeout 30s --ws fake_ws\n${w.out}`);
      expect(w.code === 0, `te wait exited ${w.code}: ${w.out}`);
      expect(
        /draft waits for approve|asks:|submitted for review/.test(w.out),
        `te wait printed no inbox entry: ${w.out}`,
      );

      const a = te(home, ["agents-md"]);
      rec(`$ te agents-md\n${a.out}`);
      expect(a.code === 0, `te agents-md exited ${a.code}: ${a.out}`);
      expect(
        a.out.includes("# TeamEngage agent protocol"),
        `agents-md misses the protocol header: ${a.out.slice(0, 200)}`,
      );
      // the snippet names the port of the daemon that actually answered
      expect(
        a.out.includes(`curl http://127.0.0.1:${daemon!.port}/agent`),
        `agents-md names the wrong port: ${a.out.slice(0, 400)}`,
      );
      // TE-0354: the snippet is the short text — the start call and the
      // rules pointer, not the old step list
      expect(
        a.out.includes("agent/start") && a.out.includes("rules <topic> for the detail"),
        "agents-md misses the start call or the rules pointer",
      );

      const h = te(home, ["help", "all"]);
      rec(`$ te help all\n${h.out.slice(0, 300)}`);
      expect(h.code === 0, `te help all exited ${h.code}: ${h.out}`);
      for (const c of ["te — every command", "init", "wait", "ops list", "agents-md", "machines", "ui"]) {
        expect(h.out.includes(c), `te help all misses '${c}'`);
      }
    });

    // ---- TE-0400: a third pack proves the kernel generic — the brainstorm
    // e2e boots its own daemon on packs:[brainstorm] under its own scratch
    // home and walks a spark through the whole work loop
    await step("21-brainstorm-pack", () => {
      const r = spawnSync(
        process.execPath,
        ["--experimental-strip-types", join(REPO_ROOT, "test", "e2e", "brainstorm.ts")],
        {
          env: { ...process.env, TEAMENGAGE_HOME: join(home, "bs-home") },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      rec(`$ brainstorm e2e — own daemon on packs:[brainstorm]\n${r.stdout}${r.stderr}`);
      expect(r.status === 0, `brainstorm e2e exited ${r.status}:\n${r.stdout}${r.stderr}`);
    });
  } finally {
    // ---- stop the daemon, always ----
    if (daemon) {
      if (process.env.E2E_DEBUG) writeFileSync("/tmp/te-e2e-daemon.log", daemon.output());
      await daemon.stop();
      rec("daemon stopped");
      process.stdout.write("[e2e] daemon stopped\n");
    }
  }

  // ---- final checks: transcript + the real install untouched ----
  try {
    snapshot("99-transcript", transcript.join(""));
  } catch (e) {
    failures.push((e as Error).message);
  }

  const daemonJsonAfter = existsSync(join(realHome, "daemon.json"))
    ? readFileSync(join(realHome, "daemon.json"), "utf8")
    : null;
  if (daemonJsonBefore !== daemonJsonAfter) {
    failures.push("the real ~/.teamengage/daemon.json changed during the run");
  }
  const fp = diffFingerprints(fpBefore, fingerprint(realHome));
  const strict = [...fp.added, ...fp.removed, ...fp.changed].filter((p) => !isVolatileTePath(p));
  const volatileChurn = [...fp.added, ...fp.removed, ...fp.changed].filter(isVolatileTePath);
  if (volatileChurn.length)
    process.stdout.write(
      `[e2e] note: unrelated churn under ~/.teamengage (${volatileChurn.length} path(s), e.g. ${volatileChurn[0]}) — ignored\n`,
    );
  if (strict.length) {
    failures.push(`~/.teamengage changed during the run: ${strict.join(", ")}`);
  }
  if (daemon && daemon.port === 4747) failures.push("the e2e daemon bound the real port 4747");

  if (failures.length) {
    process.stderr.write(`\ne2e FAILED — ${failures.length} problem(s):\n`);
    for (const f of failures) process.stderr.write(`  - ${f}\n`);
    process.stderr.write(`scratch kept at: ${home}\n`);
    return 1;
  }
  // success — remove the scratch dir only when it sits under the OS temp dir
  try {
    const realScratch = realpathSync(home);
    const realTmp = realpathSync(tmpdir());
    if (realScratch.startsWith(realTmp + sep)) rmSync(home, { recursive: true, force: true });
  } catch {
    /* keep it — not fatal */
  }
  process.stdout.write("\ne2e PASSED — full loop ran on a real daemon, real install untouched\n");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`e2e harness: ${(e as Error).stack ?? e}\n`);
    process.exit(1);
  },
);

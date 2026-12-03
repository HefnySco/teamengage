import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { EventLog, readAllEvents, eventFilePath } from "../../src/core/events/log.js";
import { MailStore } from "../../src/daemon/store/mail.js";
import { resolveDoubleClaim, claimToYaml, parseClaimFile } from "../../src/core/claims/claims.js";
import {
  jobLockPath,
  writeLockFile,
  readLockFile,
  readLockFiles,
  removeLockFile,
  TargetLock,
} from "../../src/core/ops/lock.js";
import { JobStore, Job } from "../../src/core/ops/job.js";
import { Playbook } from "../../src/core/ops/playbook.js";
import { PlansStore } from "../../src/daemon/store/store.js";
import { WorkspaceOps } from "../../src/daemon/api/ops.js";
import { SessionRegistry } from "../../src/daemon/sessions/sessions.js";
import type { Session } from "../../src/core/model/session.js";
import { resolveWorkspace, teHome } from "../../src/core/config/config.js";
import { reconcile, checkRemoteClaims } from "../../src/daemon/sync/sync.js";
import { transition, type Actor, type TransitionCtx } from "../../src/core/state/machine.js";
import { ItemMeta } from "../../src/core/model/item.js";
import type { Claim } from "../../src/core/model/claim.js";
import { loadPack, packCandidates, isLocalRecord, isLocalObserved, type Pack } from "../../src/core/pack/load.js";
import { ObservedStore } from "../../src/core/observed/observed.js";
import { KERNEL_SYNCED_RECORDS } from "../../src/core/pack/schema.js";
import { leaseAdmission, leaseStateOf, type LeaseRecord } from "../../src/core/index/index.js";
import { probePath } from "../../src/core/ops/probe.js";
import { FakeClock } from "../../src/core/clock/clock.js";
import { ConflictError } from "../../src/core/model/errors.js";
import { REQUIRED_GITATTRIBUTES_LINES } from "../../src/core/files/gitattributes.js";
import { initCmd } from "../../src/cli/commands/init.js";
import {
  readRecords,
  sectionRecords,
  recordView,
  stripTrailer,
  trailerOf,
} from "../../src/core/files/records.js";
import { parseItemFile } from "../../src/core/files/markdown.js";
import { sectionBody } from "../../src/core/files/source.js";
import { appendLesson, readLessons } from "../../src/core/files/lessons.js";
import type { WorkspaceRuntime } from "../../src/daemon/server/context.js";

/**
 * TE-0282 (C3): conformance tests for docs/STORAGE-CONTRACT.md — one test
 * per SC-NN rule id. A rule the store breaks today is an it.todo naming
 * the id; the spec's gap list matches those todos one to one.
 */

const NOW = "2026-10-08T12:00:00Z";
const desk: Actor = { kind: "agent", session: "devin@desk#aa01", machine: "desk" };
const lap: Actor = { kind: "agent", session: "devin@lap#bb02", machine: "lap" };
const human: Actor = { kind: "human", session: "human", machine: "desk" };

let home: string;
let root: string;
let plans: string;
let store: PlansStore;
let wsr: WorkspaceRuntime;

function claimFor(
  item: string,
  machine: string,
  holder: string,
  claimed_at: string,
  targets = ["@self:src/**"],
): Claim {
  return {
    item,
    holder,
    actor: "agent",
    machine,
    targets,
    claimed_at,
    last_seen: claimed_at,
  };
}

function writeItem(id: string, status: string) {
  writeFileSync(
    join(plans, "items", "GL", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n## Summary\nx\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-sc-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "GL"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  writeItem("GL-0001", "ready");
  writeItem("GL-0002", "ready");
  writeItem("GL-0003", "ready");
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "desk");
  await store.init();
  wsr = { ws, store };
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("SC-01 — one writer per machine path", () => {
  it("the event log, the mail stream and job records live under the machine's own key", async () => {
    const eventsDir = join(home, "ev");
    const log = new EventLog(eventsDir, "desk");
    await log.append({ ts: NOW, actor: desk.session, item: "GL-0001", action: "note" });
    // every event this machine wrote landed under events/desk — nowhere else
    expect(readdirSync(eventsDir)).toEqual(["desk"]);
    expect(eventFilePath(eventsDir, "desk", NOW)).toBe(join(eventsDir, "desk", "2026-10.jsonl"));

    // the mail store names only this machine's stream file
    expect(new MailStore(plans, "desk").relFile()).toBe(join("messages", "desk.jsonl"));

    // a job record from another machine is read-only here
    const foreign: Job = Job.parse({
      id: "lap-0001",
      machine: "lap",
      playbook: "p",
      playbook_sha256: "x",
      started: { ts: NOW, by: "a" },
      steps: [],
    });
    const jobs = new JobStore(root, plans, "desk");
    await expect(jobs.abort(foreign, desk.session)).rejects.toThrow(
      "only that machine may change it",
    );
  });

  it("two machines' advice on one item never shares a path — the newest record wins the fold (TE-0362)", async () => {
    // an agent's recommendation lands at advice/<machine>/<ID>.json — each
    // machine owns its own dir, so a plans merge of the two trees can
    // never touch the same file
    writeItem("GL-0050", "ready");
    await store.reindex();
    const sessions = new SessionRegistry("desk");
    const session = (id: string, machine: string): Session => ({
      id,
      agent: "devin",
      machine,
      connected_at: NOW,
      last_seen: NOW,
    });
    const deskOps = new WorkspaceOps(
      wsr,
      sessions,
      undefined,
      home,
      new FakeClock("2026-10-08T10:00:00Z"),
    );
    const lapStore = new PlansStore(wsr.ws, "lap");
    await lapStore.init();
    const lapOps = new WorkspaceOps(
      { ws: wsr.ws, store: lapStore },
      sessions,
      undefined,
      home,
      new FakeClock("2026-10-08T11:00:00Z"),
    );

    await deskOps.advise(session("devin@desk#aa01", "desk"), "GL-0050", {
      action: "hold",
      plain: "hold it",
      reason: "the scope is unclear",
      risk: "low",
    });
    await lapOps.advise(session("devin@lap#bb02", "lap"), "GL-0050", {
      action: "drop",
      plain: "drop it",
      reason: "superseded by newer work",
      risk: "medium",
    });

    const deskFile = join(plans, "advice", "desk", "GL-0050.json");
    const lapFile = join(plans, "advice", "lap", "GL-0050.json");
    expect(deskFile).not.toBe(lapFile);
    expect(existsSync(deskFile) && existsSync(lapFile)).toBe(true);
    expect(readdirSync(join(plans, "advice")).sort()).toEqual(["desk", "lap"]);
    expect(JSON.parse(readFileSync(deskFile, "utf8")).machine).toBe("desk");
    expect(JSON.parse(readFileSync(lapFile, "utf8")).machine).toBe("lap");

    // the fold is deterministic and identical on both readers — the later
    // `at` wins, read order never decides
    const fromDesk = await deskOps.adviceFor("GL-0050");
    const fromLap = await lapOps.adviceFor("GL-0050");
    expect(fromDesk).toEqual(fromLap);
    expect(fromDesk?.machine).toBe("lap");
    expect(fromDesk?.action).toBe("drop");
  });
});

describe("SC-02 — append-only event records merge by ts (ties: machine, seq)", () => {
  it("two machines' events on one item merge in ts order — the same merged read on both", async () => {
    const eventsDir = join(home, "ev2");
    const a = new EventLog(eventsDir, "desk");
    const b = new EventLog(eventsDir, "lap");
    // written interleaved and out of order — merge order must not follow write order
    await a.append({
      ts: "2026-11-28T10:00:03.000Z",
      actor: desk.session,
      item: "SC-0001",
      action: "claim",
    });
    await b.append({
      ts: "2026-11-28T10:00:01.000Z",
      actor: lap.session,
      item: "SC-0001",
      action: "claim",
    });
    await b.append({
      ts: "2026-11-28T10:00:03.000Z",
      actor: lap.session,
      item: "SC-0001",
      action: "log",
    });
    await a.append({
      ts: "2026-11-28T10:00:02.000Z",
      actor: desk.session,
      item: "SC-0001",
      action: "submit",
    });

    const merged = (await readAllEvents(eventsDir)).events.filter((e) => e.item === "SC-0001");
    expect(merged.map((e) => `${e.machine}@${e.ts}#${e.seq}`)).toEqual([
      "lap@2026-11-28T10:00:01.000Z#1",
      "desk@2026-11-28T10:00:02.000Z#2",
      "desk@2026-11-28T10:00:03.000Z#1", // ts tie → machine id
      "lap@2026-11-28T10:00:03.000Z#2",
    ]);
    // the merge is a pure function of the directory: a second reader — the
    // other machine's view — sees the identical order
    const again = (await readAllEvents(eventsDir)).events.filter((e) => e.item === "SC-0001");
    expect(again).toEqual(merged);
  });
});

describe("SC-03 — a record updated by appended lines folds by id", () => {
  it("a message line on another machine wins by state rank, not by file order", async () => {
    const msgHome = join(home, "mail");
    const send = new MailStore(msgHome, "desk");
    const deliver = new MailStore(msgHome, "lap");
    const m = await send.send({ item: "GL-0001", text: "hi", priority: "normal", from: "human" });
    // the delivered state is appended by a different machine into ITS stream
    await deliver.update(m.id, { state: "delivered", delivered_at: "2026-10-08T13:00:00Z" });
    const seen = await new MailStore(msgHome, "viewer").list("GL-0001");
    expect(seen).toHaveLength(1);
    expect(seen[0].state).toBe("delivered");
    expect(seen[0].delivered_at).toBe("2026-10-08T13:00:00Z");
    // both per-machine streams exist — the fold, not a file rewrite, carried the state
    expect(readdirSync(join(msgHome, "messages")).sort()).toEqual(["desk.jsonl", "lap.jsonl"]);
  });
});

describe("SC-04 — mutable keyed state is file-per-key", () => {
  it("claims, decisions, verify results and locks each live one record per file", async () => {
    // a real claim write lands at claims/<ID>.yaml
    const v = store.idx.get("GL-0002")!.meta.version;
    await store.perform(
      "GL-0002",
      v,
      desk,
      // a path away from the SC-06 pair so their reconcile test is undisturbed
      { type: "claim", claim: claimFor("GL-0002", "desk", desk.session, NOW, ["@self:docs/**"]) },
      { depsDone: true },
    );
    const claimPath = join(plans, "claims", "GL-0002.yaml");
    expect(existsSync(claimPath)).toBe(true);
    expect(parseClaimFile(readFileSync(claimPath, "utf8")).item).toBe("GL-0002");

    // a decision write lands at decisions/<ID>.md
    const v3 = store.idx.get("GL-0003")!.meta.version;
    await store.perform("GL-0003", v3, human, {
      type: "record_decision",
      decisionId: "D-0001",
      decisionTitle: "pick X",
    });
    expect(existsSync(join(plans, "decisions", "D-0001.md"))).toBe(true);

    // a verify write lands at verify/<ID>.yaml — latest result per (check, actor)
    await store.recordVerify(
      "GL-0001",
      { check: "parity", exit_code: 0, passed: true, commit: "abc", at: NOW, actor: human.session },
      "- verify parity ok",
      human,
    );
    const verifyPath = join(plans, "verify", "GL-0001.yaml");
    expect(existsSync(verifyPath)).toBe(true);
    const vf = YAML.parse(readFileSync(verifyPath, "utf8")) as { results: { check: string }[] };
    expect(vf.results.map((r) => r.check)).toEqual(["parity"]);

    // a lease record lands at ops/locks/<target>/<job>.yaml — one file
    // per (target, job), so two takes never share a path (SC-10)
    const locksDir = join(plans, "ops", "locks");
    const lock: TargetLock = { target: "rpi5", job: "desk-0001", machine: "desk", ts: NOW };
    const lockPath = writeLockFile(locksDir, lock);
    expect(lockPath).toBe(jobLockPath(locksDir, "rpi5", "desk-0001"));
    // the holder's live job record is what makes the lease live (SC-09)
    const jobsDir = join(plans, "ops", "jobs", "desk");
    mkdirSync(jobsDir, { recursive: true });
    writeFileSync(
      join(jobsDir, "desk-0001.yaml"),
      YAML.stringify({
        id: "desk-0001",
        machine: "desk",
        playbook: "deploy",
        playbook_sha256: "x",
        status: "running",
        started: { ts: NOW, by: "t" },
        steps: [],
      }),
    );
    expect(readLockFile(locksDir, "rpi5")).toEqual(lock);
    expect(jobLockPath(locksDir, "other", "desk-0001")).not.toBe(lockPath);
    expect(removeLockFile(locksDir, "rpi5")).toBe(lockPath);
  });
});

describe("SC-05 — keyed writes are compare-and-swap on the record version", () => {
  it("a write against a stale version is refused, never merged", async () => {
    const current = store.idx.get("GL-0001")!.meta.version;
    await expect(
      store.perform("GL-0001", current + 9, human, { type: "hold", reason: "stale write" }),
    ).rejects.toThrow(ConflictError);
    expect(store.idx.get("GL-0001")!.meta.status).toBe("ready"); // untouched
  });
});

describe("SC-06 — a claim conflict goes to the earlier claim", () => {
  it("the earlier claimed_at wins deterministically, whatever the input order", () => {
    const earlier = claimFor("GL-0009", "desk", desk.session, "2026-10-08T10:00:00Z");
    const later = claimFor("GL-0009", "lap", lap.session, "2026-10-08T11:00:00Z");
    for (const order of [
      [earlier, later],
      [later, earlier],
    ]) {
      const { winner, losers } = resolveDoubleClaim(order);
      expect(winner).toBe(earlier);
      expect(losers).toEqual([later]);
    }
    // tie on claimed_at: machine id decides, then holder
    const tie = claimFor("GL-0009", "aaa", lap.session, earlier.claimed_at);
    expect(resolveDoubleClaim([earlier, tie]).winner).toBe(tie);
  });

  it("post-pull reconcile marks the loser's claim file conflicted — never deletes it", async () => {
    // two claims with overlapping targets, as they land after a merge
    writeFileSync(
      join(plans, "claims", "GL-0101.yaml"),
      claimToYaml(claimFor("GL-0101", "desk", desk.session, "2026-10-08T10:00:00Z")),
    );
    writeFileSync(
      join(plans, "claims", "GL-0102.yaml"),
      claimToYaml(claimFor("GL-0102", "lap", lap.session, "2026-10-09T10:00:00Z")),
    );
    await store.reindex();
    const marked = await reconcile(wsr);
    expect(marked).toEqual(["GL-0102"]);
    // the loser file is still there — marked, not removed (SC-08's half here)
    const loser = parseClaimFile(readFileSync(join(plans, "claims", "GL-0102.yaml"), "utf8"));
    expect(loser.conflicted).toBe(true);
    const winner = parseClaimFile(readFileSync(join(plans, "claims", "GL-0101.yaml"), "utf8"));
    expect(winner.conflicted).toBeUndefined();
    // a second reconcile marks nothing again — the resolution is stable
    expect(await reconcile(wsr)).toEqual([]);
  });
});

describe("SC-07 — the synced/local split is by path", () => {
  it("synced records live in the plans dir; machine-local records live under ~/.teamengage", () => {
    // the stores above wrote synced records inside the plans dir
    for (const rel of ["claims/GL-0002.yaml", "verify/GL-0001.yaml", "decisions/D-0001.md"]) {
      expect(existsSync(join(plans, rel))).toBe(true);
    }
    const local = teHome(home);
    // machine-local record paths resolve under ~/.teamengage, never the plans dir
    for (const p of [
      probePath("rpi5", home),
      join(local, "ops-logs", "desk-0001", "build.log"),
      join(local, "verify-logs", "GL-0001.log"),
      join(local, "transcripts", "ws", "M-01.jsonl.gz"),
    ]) {
      expect(p.startsWith(local)).toBe(true);
      expect(p.startsWith(plans)).toBe(false);
    }
  });
});

describe("SC-08 — a synced copy is evidence, not authority", () => {
  it("a verdict on a foreign-machine claim never deletes or rewrites the claim (TE-0175)", () => {
    const meta = ItemMeta.parse({ id: "GL-0013", type: "task", title: "t", status: "in_review" });
    const foreign: Claim = {
      item: "GL-0013",
      holder: lap.session,
      actor: "agent",
      machine: "lap",
      targets: [],
      claimed_at: NOW,
      last_seen: NOW,
    };
    const ctx: TransitionCtx = { now: NOW, claim: foreign, holderAway: true };
    // a peer reviewer's model must differ from the submitter's
    const reviewer: Actor = { kind: "agent", session: "gemini-cli@desk#77b0", machine: "desk" };
    const r = transition(
      meta,
      { type: "review", verdict: "issues", note: "acceptance fails" },
      reviewer,
      ctx,
    );
    // the item stays for its machine's holder; the synced claim is untouched
    expect(r.meta.status).toBe("in_review");
    expect(r.effects).toEqual([]);
  });
});

describe("SC-09 — a live exclusive lease refuses a second taker", () => {
  const spec = {
    exclusive: true,
    held_by: ["running", "waiting", "failed"],
    paths: "ops/locks/{target}.yaml",
  };
  const holder = (status: string) => ({ meta: { status } as unknown as ItemMeta });
  const record: LeaseRecord = { target: "cloud", holder: "lap-0007", machine: "lap", ts: NOW };

  it("the first live lease is authoritative — a second write on the target is refused", () => {
    expect(leaseStateOf(spec, record, holder("running"))).toBe("live");
    const refused = leaseAdmission(spec, "cloud", record, holder("running"));
    expect(refused.ok).toBe(false);
    // a released lease frees the target — the record is dead, a new take is fine
    expect(leaseAdmission(spec, "cloud", record, holder("succeeded")).ok).toBe(true);
    // a lock record carries the shared-state fields the conflict rule reads
    expect(TargetLock.parse({ ...record, job: "lap-0007", unsynced: true }).unsynced).toBe(true);
  });
});

describe("SC-10 — a double lease across a sync gap goes to the earlier ts", () => {
  const pb = (target: string) =>
    Playbook.parse({ name: "deploy", target, steps: [{ id: "s1", kind: "cmd", run: "x" }] });

  /** a synced job record — the lock's liveness half (SC-09) */
  const jobFile = (machine: string, id: string, status = "running") => {
    const dir = join(plans, "ops", "jobs", machine);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${id}.yaml`),
      YAML.stringify({
        id,
        machine,
        playbook: "deploy",
        playbook_sha256: "x",
        status,
        started: { ts: NOW, by: "a" },
        steps: [],
      }),
    );
  };

  it("two live locks on one target resolve like claims: the earlier ts wins and the loser is marked on its own machine", async () => {
    const locksDir = join(plans, "ops", "locks");
    mkdirSync(join(root, "ops"), { recursive: true });
    writeFileSync(join(root, "ops", "deploy.playbook.yaml"), YAML.stringify(pb("cloud")));
    // desk takes the lock for real — it lands at <target>/<job>.yaml
    const jobs = new JobStore(root, plans, "desk");
    const mine = await jobs.start(pb("cloud"), { by: "tester" });
    // a pull then lands lap's earlier take — same target, its own path
    jobFile("lap", "lap-0001");
    writeLockFile(locksDir, { target: "cloud", job: "lap-0001", machine: "lap", ts: "2000-01-01T00:00:00Z" });

    const notified: string[] = [];
    await reconcile(wsr, (m) => notified.push(m));
    // lap's earlier ts wins; desk's own record is marked — never deleted
    const mineEntry = readLockFiles(locksDir, "cloud").find((e) => e.lock.job === mine.id)!;
    expect(mineEntry.lock.conflicted).toBe(true);
    expect(mineEntry.path).toBe(jobLockPath(locksDir, "cloud", mine.id));
    // lap's record is untouched — a lock another machine owns is never rewritten (SC-08)
    const lapEntry = readLockFiles(locksDir, "cloud").find((e) => e.lock.job === "lap-0001")!;
    expect(lapEntry.lock.conflicted).toBeUndefined();
    expect(readLockFile(locksDir, "cloud")?.job).toBe("lap-0001");
    expect(notified.some((m) => m.includes("lock conflict"))).toBe(true);
    // the resolution is stable — a second reconcile marks nothing again
    await reconcile(wsr);
    expect(readLockFiles(locksDir, "cloud").filter((e) => e.lock.conflicted)).toHaveLength(1);
    // the loser's next step is refused — the job stops at a gate for the human
    await expect(jobs.stepResult(mine, pb("cloud"), "s1", { exit_code: 0 }, "tester")).rejects.toThrow(
      /lost the lock/,
    );
    // the human aborts the loser — the dead record is released, the winner stays
    await jobs.abort(mine, "human");
    expect(readLockFiles(locksDir, "cloud").map((e) => e.lock.job)).toEqual(["lap-0001"]);
    expect(readLockFile(locksDir, "cloud")?.job).toBe("lap-0001");
  });

  it("a later take on the losing machine cannot erase the mark; with no live rival left it clears", async () => {
    const locksDir = join(plans, "ops", "locks");
    mkdirSync(join(root, "ops"), { recursive: true });
    writeFileSync(join(root, "ops", "deploy.playbook.yaml"), YAML.stringify(pb("cloud2")));
    // desk's job loses to lap's earlier take after a pull
    const jobs = new JobStore(root, plans, "desk");
    const loser = await jobs.start(pb("cloud2"), { by: "tester" });
    jobFile("lap", "lap-0001");
    writeLockFile(locksDir, { target: "cloud2", job: "lap-0001", machine: "lap", ts: "2000-01-01T00:00:00Z" });
    await reconcile(wsr);
    await expect(jobs.stepResult(loser, pb("cloud2"), "s1", { exit_code: 0 }, "tester")).rejects.toThrow(
      /lost the lock/,
    );

    // the human releases the winning lock on lap — lap's record is gone after a sync
    removeLockFile(locksDir, "cloud2", "lap-0001");
    // a NEW job on the losing machine takes the target — its record is a
    // different file, so the loser's mark is never overwritten
    const fresh = await jobs.start(pb("cloud2"), { by: "tester" });
    expect(fresh.id).not.toBe(loser.id);
    const loserEntry = readLockFiles(locksDir, "cloud2").find((e) => e.lock.job === loser.id)!;
    expect(loserEntry.lock.conflicted).toBe(true);
    // the old loser stays gated — now by the fresh job's live record
    await expect(jobs.stepResult(loser, pb("cloud2"), "s1", { exit_code: 0 }, "tester")).rejects.toThrow(
      /lost the lock/,
    );

    // the fresh job finishes and releases — no live rival remains
    await jobs.stepResult(fresh, pb("cloud2"), "s1", { exit_code: 0 }, "tester");
    // the loser's next step clears the mark and proceeds — it holds the target again
    const done = await jobs.stepResult(loser, pb("cloud2"), "s1", { exit_code: 0 }, "tester");
    expect(done.status).toBe("succeeded");
    expect(readLockFiles(locksDir, "cloud2")).toHaveLength(0);
  });

  it("a stale record with an earlier ts is not the effective lock — the holder's job decides", async () => {
    const locksDir = join(plans, "ops", "locks");
    // a dead job's record beside a live later take
    jobFile("desk", "desk-0040", "succeeded");
    writeLockFile(locksDir, { target: "gone", job: "desk-0040", machine: "desk", ts: "2000-01-01T00:00:00Z" });
    jobFile("lap", "lap-0002");
    const live: TargetLock = { target: "gone", job: "lap-0002", machine: "lap", ts: NOW };
    writeLockFile(locksDir, live);
    // the earlier record is stale — the live take is the effective lock
    expect(readLockFile(locksDir, "gone")?.job).toBe("lap-0002");
  });

  it("a lock written in the old single-file layout still loads and still refuses a second taker", async () => {
    const locksDir = join(plans, "ops", "locks");
    mkdirSync(locksDir, { recursive: true });
    jobFile("lap", "lap-0009");
    writeFileSync(
      join(locksDir, "solo.yaml"),
      YAML.stringify({ target: "solo", job: "lap-0009", machine: "lap", ts: NOW }),
    );
    expect(readLockFile(locksDir, "solo")?.job).toBe("lap-0009");
    const jobs = new JobStore(root, plans, "desk");
    await expect(jobs.start(pb("solo"), { by: "tester" })).rejects.toMatchObject({
      code: "OPS_TARGET_BUSY",
    });
  });
});

describe("SC-11 — synced append-only and regenerated files merge by union", () => {
  it("te init provisions .gitattributes at the plans repo root; git applies merge=union to the synced paths", async () => {
    const r = join(home, "ga-ws");
    mkdirSync(r, { recursive: true });
    // overlay layout — the task folder is the plans repo, like de_tasks
    execFileSync("git", ["init", "-b", "main"], { cwd: r });
    // an existing .gitattributes keeps its lines — only the missing ones are added
    writeFileSync(join(r, ".gitattributes"), "# custom\n*.bin binary\n");
    expect(await initCmd(["--root", r, "--overlay", "--name", "ga", "--prefix", "ga"], home)).toBe(0);

    const attr = join(r, ".gitattributes");
    const text = readFileSync(attr, "utf8");
    expect(text).toContain("*.bin binary");
    for (const line of REQUIRED_GITATTRIBUTES_LINES) {
      expect(text).toContain(line);
    }
    // the paths the store actually writes carry merge=union — git itself answers
    const check = (p: string) =>
      execFileSync("git", ["-C", r, "check-attr", "merge", "--", p], { encoding: "utf8" }).trim();
    expect(check(".teamengage/events/desk/2026-10.jsonl")).toBe(
      ".teamengage/events/desk/2026-10.jsonl: merge: union",
    );
    expect(check(".teamengage/messages/desk.jsonl")).toBe(".teamengage/messages/desk.jsonl: merge: union");
    expect(check(".teamengage/items/GA/GA-0001.md")).toBe(".teamengage/items/GA/GA-0001.md: merge: union");
    expect(check("machines/desk.machine.trans.md")).toBe("machines/desk.machine.trans.md: merge: union");

    // a second init is a no-op — a present line is never duplicated
    const before = readFileSync(attr, "utf8");
    expect(await initCmd(["--root", r, "--overlay", "--name", "ga"], home)).toBe(0);
    expect(readFileSync(attr, "utf8")).toBe(before);
  });

  it("a standard-layout workspace gets the same lines at its own repo root", async () => {
    const r = join(home, "ga-std");
    mkdirSync(r, { recursive: true });
    expect(await initCmd(["--root", r, "--prefix", "gs"], home)).toBe(0);
    // standard layout: the plans dir is the git repo root
    const attr = join(r, ".teamengage", ".gitattributes");
    for (const line of REQUIRED_GITATTRIBUTES_LINES) {
      expect(readFileSync(attr, "utf8")).toContain(line);
    }
  });
});

describe("SC-12 — a pack declares its record streams, never the mechanics", () => {
  it("each pack's records: entries are {id, storage?, fields?, note} declarations with unique ids", () => {
    for (const name of ["teamengage", "ops"]) {
      const pack = loadPack(
        packCandidates(name).find((p) => p.endsWith(`packs/${name}/pack.yaml`))!,
        name,
      );
      const ids = (pack.records ?? []).map((r) => r.id);
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids).size).toBe(ids.length);
      // a declaration names the stream — id + note, its declared storage
      // and fields (TE-0387 / K4), the optional SC-13 local mark and the
      // optional SC-22 correctable mark; it can carry no merge rule or
      // absolute path
      for (const r of pack.records ?? []) {
        for (const k of Object.keys(r)) {
          expect(["id", "note", "local", "storage", "fields", "correctable"]).toContain(k);
        }
        if (r.storage) {
          expect(["section", "file"]).toContain(r.storage.kind);
          if (r.storage.kind === "section") expect(r.storage.section).toBeTruthy();
          if (r.storage.kind === "file") expect(r.storage.path).toBeTruthy();
        }
      }
    }
  });
});

describe("SC-13 — a pack can mark a record or field local", () => {
  it("every declared-local record maps to a machine-local path; no synced record carries the mark", () => {
    const local = teHome(home);
    // the SC-07 machine-local table: each declared-local record id maps to
    // a real path it lives at — the declaration must match the code path
    const localPaths: Record<string, string> = {
      transcript: join(local, "transcripts", "ws", "DISC-01.jsonl.gz"),
      verify_log: join(local, "verify-logs", "GL-0001.log"),
      probe: probePath("rpi5", home),
      reach_probe: join(local, "ops-probes", "reach", "prod.json"),
    };
    const seenLocal = new Set<string>();
    for (const name of ["teamengage", "ops"]) {
      const pack = loadPack(
        packCandidates(name).find((p) => p.endsWith(`packs/${name}/pack.yaml`))!,
        name,
      );
      // no record the kernel stores synced may carry the mark
      for (const id of KERNEL_SYNCED_RECORDS) {
        expect(isLocalRecord(pack, id), `${name}:${id} must stay synced`).toBe(false);
      }
      for (const r of pack.records ?? []) {
        if (isLocalRecord(pack, r.id)) {
          seenLocal.add(r.id);
          const p = localPaths[r.id];
          expect(p, `${name}:${r.id} is declared local but maps to no SC-07 local path`).toBeDefined();
          expect(p.startsWith(local), `${name}:${r.id} path is outside ~/.teamengage`).toBe(true);
          expect(p.startsWith(plans), `${name}:${r.id} path is inside the plans dir`).toBe(false);
        } else {
          // an unmarked record is a synced stream — it must not be a local path
          expect(localPaths[r.id], `${name}:${r.id} is machine-local but undeclared`).toBeUndefined();
        }
      }
    }
    // the table and the declarations agree exactly — a machine-local stream
    // with no declared mark would stay invisible to the kernel
    expect([...seenLocal].sort()).toEqual(Object.keys(localPaths).sort());
  });
});

describe("SC-14 — fetch/pull before a shared-state mutation; unsynced marks the residue", () => {
  it("an unreachable remote never blocks the write — the claim is marked unsynced", async () => {
    // plans repo has no remote configured: the fetch-before-claim hook cannot
    // fetch, so the claim proceeds flagged unsynced
    const claim = claimFor("GL-0200", "desk", desk.session, NOW);
    await checkRemoteClaims(wsr, claim);
    expect(claim.unsynced).toBe(true);
  });
});

describe("SC-15 — an observed value carries its time; freshness is derived, never stored", () => {
  it("a local observed value persists under ~/.teamengage/observed, and its record holds no stored freshness", () => {
    const local = teHome(home);
    for (const name of ["teamengage", "ops"]) {
      const pack = loadPack(
        packCandidates(name).find((p) => p.endsWith(`packs/${name}/pack.yaml`))!,
        name,
      );
      // a kernel-synced record id may not carry the local mark (loader refuses)
      for (const id of KERNEL_SYNCED_RECORDS) {
        expect(isLocalObserved(pack, id), `${name}:${id} must stay synced`).toBe(false);
      }
      // every declared entry resolves to its SC-07 side
      const obs = new ObservedStore({ pack, workspace: "ws", plansDir: plans, home });
      for (const id of Object.keys(pack.observed ?? {})) {
        const dir = obs.dirFor(id);
        if (isLocalObserved(pack, id)) {
          expect(dir.startsWith(local), `${name}:${id} local dir is outside ~/.teamengage`).toBe(true);
          expect(dir.startsWith(plans), `${name}:${id} local dir is inside the plans dir`).toBe(false);
        } else {
          expect(dir).toBe(join(plans, "observed", id));
        }
      }
    }
    // a real write lands outside the plans dir and the record holds
    // {value, observed_at, source} — freshness stays derived
    const pack = loadPack(
      packCandidates("teamengage").find((p) => p.endsWith("packs/teamengage/pack.yaml"))!,
      "teamengage",
    );
    const obs = new ObservedStore({ pack, workspace: "ws", plansDir: plans, home });
    obs.put("holder_liveness", "devin@desk", true, "heartbeat");
    const raw = JSON.parse(
      readFileSync(join(local, "observed", "ws", "holder_liveness", "devin@desk.json"), "utf8"),
    );
    expect(raw.value).toBe(true);
    expect(Date.parse(raw.observed_at)).not.toBeNaN();
    expect(raw.source).toBe("heartbeat");
    expect("fresh" in raw || "freshness" in raw || "expires_at" in raw).toBe(false);
    expect(existsSync(join(plans, "observed", "holder_liveness"))).toBe(false);
    rmSync(join(local, "observed"), { recursive: true, force: true });
  });
});

describe("SC-16 — an observation on an edge is file-per-(machine, edge)", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });

  /** a pack declaring an observed instance field on a relation (K-a) */
  const EDGE_PACK = {
    name: "ops",
    relations: [
      {
        id: "installed_on",
        field: "apps",
        instance_fields: {
          version: { kind: "string", observed: { max_age: "24h" } },
        },
      },
    ],
  } as unknown as Pack;

  it("two machines write observations on their own edges and a plans merge never conflicts", () => {
    // a real plans sync: one bare remote, one clone per machine
    const remote = join(home, "sc16-remote.git");
    execFileSync("git", ["init", "--bare", "-b", "main", remote]);
    const seed = join(home, "sc16-seed");
    mkdirSync(seed, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: seed });
    git(seed, "config", "user.email", "t@t");
    git(seed, "config", "user.name", "t");
    writeFileSync(join(seed, "README"), "plans\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "init");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-u", "origin", "main");
    const clone = (m: string) => {
      const dir = join(home, `sc16-${m}`);
      execFileSync("git", ["clone", remote, dir]);
      git(dir, "config", "user.email", "t@t");
      git(dir, "config", "user.name", "t");
      return dir;
    };
    const deskPlans = clone("desk");
    const lapPlans = clone("lap");

    // desk observes a version on its own installed_on edge — the record
    // lands under the writer machine's path and commits alone
    const desk = new ObservedStore({
      pack: EDGE_PACK,
      workspace: "ws",
      plansDir: deskPlans,
      home,
      machine: "desk",
    });
    desk.putEdge("installed_on", "version", "de_comm", "2.7.10", "probe");
    git(deskPlans, "add", "-A");
    git(deskPlans, "commit", "-m", "desk observation");
    git(deskPlans, "push");

    // lap diverges: its own edge observation commits before it pulls
    const lap = new ObservedStore({
      pack: EDGE_PACK,
      workspace: "ws",
      plansDir: lapPlans,
      home,
      machine: "lap",
    });
    lap.putEdge("installed_on", "version", "de_ai", "1.2.3", "scan");
    git(lapPlans, "add", "-A");
    git(lapPlans, "commit", "-m", "lap observation");

    // the pull merges clean — the single-writer paths never meet
    git(lapPlans, "fetch", "origin");
    git(lapPlans, "merge", "--no-edit", "origin/main");
    const deskFile = join(
      "observed", "edges", "desk", "installed_on.version", "de_comm.json",
    );
    const lapFile = join(
      "observed", "edges", "lap", "installed_on.version", "de_ai.json",
    );
    expect(existsSync(join(lapPlans, deskFile))).toBe(true);
    expect(existsSync(join(lapPlans, lapFile))).toBe(true);
    // each record still reads back on either side
    expect(lap.getEdge("installed_on", "version", "de_comm", "desk")?.value).toBe("2.7.10");
    // desk pulls the other way — the same merged state lands there too
    git(lapPlans, "push");
    git(deskPlans, "fetch", "origin");
    git(deskPlans, "merge", "--ff-only", "origin/main");
    expect(desk.getEdge("installed_on", "version", "de_ai", "lap")?.value).toBe("1.2.3");
  });
});

describe("SC-17 — an observed value may keep a bounded series", () => {
  it("a declared history bound keeps the earlier sightings inside the same file-per-key record", () => {
    // the ops pack declares history: {keep: 5} on the installed_on
    // version — the series lives in the same SC-16 record file
    const pack = loadPack(
      packCandidates("ops").find((p) => p.endsWith("packs/ops/pack.yaml"))!,
      "ops",
    );
    const clock = new FakeClock(NOW);
    const obs = new ObservedStore({
      pack,
      workspace: "ws",
      plansDir: plans,
      home,
      machine: "desk",
      clock,
    });
    const edgeFile = join(
      plans,
      "observed",
      "edges",
      "desk",
      "installed_on.version",
      "de_x.json",
    );
    for (const v of ["1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6"]) {
      obs.putEdge("installed_on", "version", "de_x", v, "probe");
      clock.advance(60_000);
    }
    const raw = JSON.parse(readFileSync(edgeFile, "utf8"));
    // keep: 5 — the latest plus the four newest earlier sightings,
    // newest-first; the two oldest are gone from the record
    expect(raw.value).toBe("1.6");
    expect(raw.history.map((h: { value: string }) => h.value)).toEqual([
      "1.5",
      "1.4",
      "1.3",
      "1.2",
    ]);
    expect(readFileSync(edgeFile, "utf8")).not.toMatch(/1\.[01]/);
    // every entry carries its own sighting time and source (SC-15 shape)
    for (const h of raw.history) {
      expect(Date.parse(h.observed_at)).not.toBeNaN();
      expect(h.source).toBe("probe");
    }

    // a sighting of an unchanged value refreshes the latest entry's
    // observed_at and adds no entry — the bound never grows
    const at = clock.iso();
    obs.putEdge("installed_on", "version", "de_x", "1.6", "probe2");
    const again = JSON.parse(readFileSync(edgeFile, "utf8"));
    expect(again.value).toBe("1.6");
    expect(again.observed_at).toBe(at);
    expect(again.source).toBe("probe2");
    expect(again.history.map((h: { value: string }) => h.value)).toEqual([
      "1.5",
      "1.4",
      "1.3",
      "1.2",
    ]);
  });

  it("a keep_for bound keeps the sightings inside the window back from the latest sighting", () => {
    const WINDOW_PACK = {
      name: "t",
      observed: { mileage: { max_age: "30d", local: true, history: { keep_for: "2h" } } },
    } as unknown as Pack;
    const clock = new FakeClock(NOW);
    const obs = new ObservedStore({
      pack: WINDOW_PACK,
      workspace: "ws",
      plansDir: plans,
      home,
      clock,
    });
    obs.put("mileage", "car", 10);
    clock.advance(90 * 60_000); // +1h30m
    obs.put("mileage", "car", 20);
    clock.advance(60 * 60_000); // +2h30m — the first sighting is past the window
    const last = obs.put("mileage", "car", 30);
    expect(last.history?.map((h) => h.value)).toEqual([20]);
    // the local side of SC-07 still holds — the series file sits under
    // ~/.teamengage/observed, never the plans dir
    const local = teHome(home);
    expect(
      existsSync(join(local, "observed", "ws", "mileage", "car.json")),
    ).toBe(true);
    expect(existsSync(join(plans, "observed", "mileage"))).toBe(false);
  });
});

describe("SC-18 — a record loads without provenance, never a refusal", () => {
  it("pre-contract section lines and lesson lines parse with basis unknown", async () => {
    // an item file whose record sections carry no trailer — what every
    // plans repo held before the contract
    writeItem("GL-0060", "done");
    const p = join(plans, "items", "GL", "GL-0060.md");
    const text = readFileSync(p, "utf8");
    const withOld = `${text}
## Log
- 2026-10-01T08:00:00Z human approved plan
- 2026-10-01T08:10:00Z devin@desk#aa01 claimed

## Evidence
- commit 8881da3
- tests: npm test — all pass

## Review
- 2026-10-01T09:00:00Z claude@lap#bb02 ok — looks right
  findings:
  1. [report] nothing to add
`;
    writeFileSync(p, withOld);
    const parsed = parseItemFile(withOld, p);
    const recs = sectionRecords(parsed.sections, "GL-0060");
    expect(recs.map((r) => r.stream)).toEqual([
      "log",
      "log",
      "evidence",
      "evidence",
      "review",
    ]);
    for (const r of recs) {
      expect(r.basis.kind).toBe("unknown");
      expect(r.body).not.toContain("te:rec");
    }
    // the prefix still gives at + actor; the machine reads off the session id
    expect(recs[0].actor).toEqual({ session: "human", machine: "unknown" });
    expect(recs[1].actor).toEqual({ session: "devin@desk#aa01", machine: "desk" });
    expect(recs.at(-1)!.fields.verdict).toBe("ok");

    // an old lesson line — `- <date> <session> — <text>` — loads the same way
    mkdirSync(join(plans, "lessons"), { recursive: true });
    writeFileSync(
      join(plans, "lessons", "old.md"),
      `# lessons — #old\n\n- 2026-10-02 claude@lap#bb02 — never trust a stale lock\n`,
    );
    const lessonRecs = readRecords(
      "lesson",
      readFileSync(join(plans, "lessons", "old.md"), "utf8"),
    );
    expect(lessonRecs[0].at).toBe("2026-10-02");
    expect(lessonRecs[0].actor).toEqual({ session: "claude@lap#bb02", machine: "lap" });
    expect(lessonRecs[0].basis.kind).toBe("unknown");
    // and the plain readLessons text is unchanged — no trailer to strip
    expect((await readLessons(plans, "old"))[0]).toBe(
      "2026-10-02 claude@lap#bb02 — never trust a stale lock",
    );
  });
});

describe("SC-19 — one append path per stream kind", () => {
  it("a store write to a record section carries the mark; a non-record section stays bare", async () => {
    // the same writeItemDoc path discriminates by the pack's declared
    // streams — Evidence is a stream, Notes is not
    const v = store.idx.get("GL-0001")!.meta.version;
    await store.annotate("GL-0001", {
      heading: "Evidence",
      lines: ["- commit repo@abc1234 the change"],
      actor: desk,
      basis: { kind: "record", ref: "verify:GL-0001" },
    });
    await store.annotate("GL-0001", {
      heading: "Notes",
      lines: ["- a plain note, not a record"],
      actor: desk,
    });
    const itemPath = join(plans, store.idx.get("GL-0001")!.path);
    const text = readFileSync(itemPath, "utf8");
    const evLine = sectionBody(text, "Evidence")!
      .split("\n")
      .find((l) => l.includes("abc1234"))!;
    expect(evLine).toContain("<!-- te:rec");
    expect(trailerOf(evLine)).toMatchObject({
      session: desk.session,
      machine: "desk",
      basis: { kind: "record", ref: "verify:GL-0001" },
    });
    const noteLine = sectionBody(text, "Notes")!
      .split("\n")
      .find((l) => l.includes("plain note"))!;
    expect(noteLine).not.toContain("te:rec");

    // a transition's own log line is a record too — the ## Log entry
    // the hold writes lands through the same append
    const v2 = store.idx.get("GL-0001")!.meta.version;
    await store.perform("GL-0001", v2, human, { type: "hold", reason: "sc-19" });
    const logLine = sectionBody(readFileSync(itemPath, "utf8"), "Log")!
      .split("\n")
      .find((l) => l.includes("put on hold"))!;
    expect(logLine).toContain("<!-- te:rec");

    // the lesson stream goes through appendRecordFile — same mark
    await appendLesson(plans, "sc19", desk.session, "the append path is one", NOW, {
      machine: "desk",
      basis: { kind: "item", ref: "GL-0001" },
    });
    const lessonFile = readFileSync(join(plans, "lessons", "sc19.md"), "utf8");
    expect(lessonFile).toContain(`<!-- te:rec ${NOW} ${desk.session} desk item:GL-0001 -->`);
    void v;
  });
});

describe("SC-20 — one typed read path", () => {
  it("the read returns kernel records and the readable view never shows a trailer", async () => {
    // the SC-19 writes above left records on GL-0001 — read them back typed
    const itemPath = join(plans, store.idx.get("GL-0001")!.path);
    const recs = sectionRecords(
      parseItemFile(readFileSync(itemPath, "utf8"), itemPath).sections,
      "GL-0001",
    );
    const ev = recs.find((r) => r.stream === "evidence" && r.body.includes("abc1234"))!;
    expect(ev.at).not.toBe("unknown");
    expect(ev.actor).toEqual({ session: desk.session, machine: "desk" });
    expect(ev.basis).toEqual({ kind: "record", ref: "verify:GL-0001" });
    expect(ev.fields.commits).toEqual(["abc1234"]);
    // the hold log line records the writing actor
    const hold = recs.find((r) => r.stream === "log" && r.body.includes("put on hold"))!;
    expect(hold.actor).toEqual({ session: "human", machine: "desk" });
    expect(hold.basis).toEqual({ kind: "item", ref: "GL-0001" });

    // the view form: no comment mark, the hidden provenance rendered
    const view = recordView("evidence", `- commit repo@abc1234 the change <!-- te:rec ${NOW} ${desk.session} desk record:verify:GL-0001 -->`);
    expect(view).not.toContain("<!--");
    expect(view).toContain("by devin@desk#aa01");
    expect(view).toContain("of verify:GL-0001");

    // brief/history/search never leak the mark: ops.ts reads its sections
    // through recordView/stripTrailer and history.ts through stripTrailer
    const opsSrc = readFileSync(join(process.cwd(), "src/daemon/api/ops.ts"), "utf8");
    expect(opsSrc).toContain("recordView");
    expect(opsSrc).toContain("stripTrailer");
    const histSrc = readFileSync(
      join(process.cwd(), "src/core/index/history.ts"),
      "utf8",
    );
    expect(histSrc).toContain("stripTrailer");
    // and nothing shows a raw trailer through the read path
    expect(stripTrailer(`- x <!-- te:rec ${NOW} a b item:GL-0001 -->`)).toBe("- x");
  });
});

describe("SC-21 — a record carries its provenance", () => {
  it("a store write stamps at, actor and basis; a decision keeps them on its frontmatter", async () => {
    // every annotated record above already proved the trailer — a fresh
    // one shows `at` is stored too
    await store.annotate("GL-0001", {
      heading: "Evidence",
      lines: ["- verified: parity — passed"],
      actor: desk,
      basis: { kind: "record", ref: "verify:GL-0001" },
    });
    const itemPath = join(plans, store.idx.get("GL-0001")!.path);
    const line = sectionBody(readFileSync(itemPath, "utf8"), "Evidence")!
      .split("\n")
      .find((l) => l.includes("verified: parity"))!;
    const t = trailerOf(line)!;
    expect(t.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(t.session).toBe(desk.session);
    expect(t.machine).toBe("desk");
    expect(t.basis).toEqual({ kind: "record", ref: "verify:GL-0001" });

    // a decision file carries provenance on its keys, not a trailer
    const v = store.idx.get("GL-0003")!.meta.version;
    await store.perform("GL-0003", v, human, {
      type: "record_decision",
      decisionId: "D-0009",
      decisionTitle: "keep the record contract",
    });
    const dText = readFileSync(join(plans, "decisions", "D-0009.md"), "utf8");
    const meta = YAML.parse(dText.split("---")[1]);
    expect(meta.decided_by).toBe("human");
    expect(meta.machine).toBe("desk");
    expect(meta.item).toBe("GL-0003");
    expect(meta.created).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(dText).not.toContain("te:rec");
  });
});

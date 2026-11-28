import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { Index } from "./index.js";

let dir: string;
let plans: string;

function writeItem(id: string, fields: Record<string, string> = {}, body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const p = join(plans, "items", prefix, `${id}.md`);
  const meta: Record<string, string> = {
    id,
    type: "task",
    title: `"${id} title"`,
    status: "ready",
    priority: "2",
    version: "1",
    created: "2026-10-01",
    ...fields,
  };
  const fm = Object.entries(meta)
    .map(([k, v]) => (v.includes("\n") ? v : `${k}: ${v}`))
    .join("\n")
    .replace(/^_multi_/gm, "");
  writeFileSync(p, `---\n${fm}\n---\n\n${body}`);
  return p;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "te-idx-"));
  plans = join(dir, ".teamengage");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Index", () => {
  it("derives blocked/blocks/ready/turn correctly (DESIGN §5)", async () => {
    writeItem("GL-0001", { status: "done" });
    writeItem("GL-0002", { depends_on: "[GL-0001]", parent: "TE-0001" }); // dep done → ready
    writeItem("GL-0003", { depends_on: "[GL-0002]" }); // dep ready → blocked
    writeItem("GL-0004", { status: "in_progress" });
    writeItem("TE-0001", { type: "epic", status: "draft" }, "## Children\n- GL-0002\n");
    const idx = await Index.load(plans);
    expect(idx.get("GL-0002")!.blocked).toBe(false);
    expect(idx.get("GL-0002")!.ready).toBe(true);
    expect(idx.get("GL-0003")!.blocked).toBe(true);
    expect(idx.get("GL-0003")!.ready).toBe(false);
    expect(idx.get("GL-0004")!.ready).toBe(false); // in_progress, not ready
    expect(idx.get("GL-0004")!.turn).toBe("agent");
    expect(idx.get("TE-0001")!.turn).toBe("human");
    expect(idx.get("GL-0001")!.blocks).toContain("GL-0002");
    expect(idx.get("TE-0001")!.children).toContain("GL-0002");
  });

  it("## Artifacts lines land on the indexed item; no #tags → the item's domains", async () => {
    writeItem(
      "GL-0010",
      { domains: "[android, comm]" },
      "## Summary\nx\n\n## Artifacts\n- andruav/a1.png — plain shot\n- p/b.png — tagged shot #webclient\n- p/c.png — secret !sensitive\n",
    );
    const idx = await Index.load(plans);
    const it = idx.get("GL-0010")!;
    expect(it.artifacts).toEqual([
      { path: "andruav/a1.png", caption: "plain shot", domains: ["android", "comm"], sensitive: false },
      { path: "p/b.png", caption: "tagged shot", domains: ["webclient"], sensitive: false },
      { path: "p/c.png", caption: "secret", domains: ["android", "comm"], sensitive: true },
    ]);
  });

  it("claimed items are not ready", async () => {
    mkdirSync(join(plans, "claims"), { recursive: true });
    writeFileSync(
      join(plans, "claims", "GL-0002.yaml"),
      "item: GL-0002\nholder: a@m#1\nactor: agent\nmachine: m\nclaimed_at: t\nlast_seen: t\n",
    );
    const idx = await Index.load(plans);
    expect(idx.get("GL-0002")!.ready).toBe(false);
    expect(idx.get("GL-0002")!.claim?.holder).toBe("a@m#1");
  });

  it("a plan on hold pauses its whole subtree — parts keep their status but are never ready", async () => {
    writeItem("HLD-0001", { type: "epic", status: "hold" }); // held root plan
    writeItem("HLD-0002", { type: "epic", parent: "HLD-0001" }); // sub-plan
    writeItem("HLD-0003", { parent: "HLD-0002" }); // nested task
    writeItem("HLD-0004", {}); // unrelated
    let idx = await Index.load(plans);
    expect(idx.get("HLD-0003")!.paused).toBe(true);
    expect(idx.get("HLD-0003")!.paused_by).toBe("HLD-0001");
    expect(idx.get("HLD-0003")!.ready).toBe(false); // status is ready, still not claimable
    expect(idx.get("HLD-0002")!.paused).toBe(true);
    expect(idx.get("HLD-0001")!.paused).toBe(false); // the held plan itself is not paused
    expect(idx.get("HLD-0004")!.paused).toBe(false);

    // unhold → the subtree becomes claimable again
    writeItem("HLD-0001", { type: "epic", status: "ready" });
    idx = await Index.load(plans);
    expect(idx.get("HLD-0003")!.paused).toBe(false);
    expect(idx.get("HLD-0003")!.ready).toBe(true);
  });

  it("a plan's own state never gates its subtree — a ready part is claimable whatever the plan shows", async () => {
    writeItem("UNR-0001", { type: "epic" }); // draft-status root plan
    writeItem("UNR-0002", { type: "epic", parent: "UNR-0001" }); // sub-plan
    writeItem("UNR-0003", { parent: "UNR-0002" }); // nested task
    writeItem("UNR-0006", { type: "epic", status: "dropped" }); // a dropped plan's leftovers are exempt too
    writeItem("UNR-0007", { parent: "UNR-0006" });
    const idx = await Index.load(plans);
    // the task's own status alone controls claim — the plan gate is gone
    expect(idx.get("UNR-0003")!.ready).toBe(true);
    expect(idx.get("UNR-0007")!.ready).toBe(true);
  });

  it("a new draft child on an in_progress plan does not make its ready siblings unclaimable", async () => {
    writeItem("UNR-0010", { type: "epic" });
    writeItem("UNR-0011", { parent: "UNR-0010", status: "in_progress" });
    writeItem("UNR-0012", { parent: "UNR-0010" }); // ready sibling
    let idx = await Index.load(plans);
    expect(idx.planState("UNR-0010")).toBe("in_progress");
    expect(idx.get("UNR-0012")!.ready).toBe(true);
    // a draft part lands later — the running plan and its ready part are untouched
    writeItem("UNR-0013", { parent: "UNR-0010", status: "draft" });
    idx = await Index.load(plans);
    expect(idx.planState("UNR-0010")).toBe("in_progress");
    expect(idx.get("UNR-0012")!.ready).toBe(true);
  });

  it("incremental upsertFile equals full reload", async () => {
    const idx = await Index.load(plans);
    const before = JSON.stringify([...idx.items.keys()].sort());
    const f = writeItem("GL-0009", { depends_on: "[GL-0003]" });
    await idx.upsertFile(f);
    expect(idx.get("GL-0009")!.blocked).toBe(true);
    // modify it → unblocked dep
    writeFileSync(f, readFileSync(f, "utf8").replace("GL-0003", "GL-0001"));
    await idx.upsertFile(f);
    expect(idx.get("GL-0009")!.blocked).toBe(false);
    const fresh = await Index.load(plans);
    expect(JSON.stringify([...fresh.items.keys()].sort())).toContain("GL-0009");
    expect(fresh.get("GL-0009")!.blocked).toBe(false);
    expect(before).toContain("GL-0003");
  });

  it("upsertFile on an already-indexed item is not a duplicate", async () => {
    const idx = await Index.load(plans);
    expect(idx.duplicates).toEqual([]);
    // store/watcher callers pass the ABSOLUTE path; entries store rel paths
    const f = join(plans, idx.get("GL-0001")!.path);
    await idx.upsertFile(f);
    expect(idx.duplicates).toEqual([]);
    // a second file with the same id IS a duplicate
    mkdirSync(join(plans, "items", "OT"), { recursive: true });
    const dupe = join(plans, "items", "OT", "GL-0001-copy.md");
    writeFileSync(
      dupe,
      `---\nid: GL-0001\ntype: task\ntitle: copy\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n`,
    );
    await idx.upsertFile(dupe);
    expect(idx.duplicates).toContain("GL-0001");
    rmSync(dupe);
  });

  it("removeFile drops the item", async () => {
    const idx = await Index.load(plans);
    const f = join(plans, "items", "GL", "GL-0009.md");
    idx.removeFile(f);
    expect(idx.get("GL-0009")).toBeUndefined();
  });

  it("cycles don't crash; they are recorded", async () => {
    writeItem("CY-0001", { depends_on: "[CY-0002]" });
    writeItem("CY-0002", { depends_on: "[CY-0001]" });
    const idx = await Index.load(plans);
    expect(idx.cycles.length).toBeGreaterThan(0);
    expect(idx.cycles.flat()).toContain("CY-0001");
  });

  it("invalid files are recorded, not fatal", async () => {
    const p = join(plans, "items", "GL", "BROKEN-1.md");
    writeFileSync(p, "---\nnot: [valid\n---\n");
    const idx = await Index.load(plans);
    expect([...idx.invalidFiles.keys()].some((k) => k.endsWith("BROKEN-1.md"))).toBe(true);
    rmSync(p);
  });

  it("query filters by status/project/resource/text", async () => {
    const idx = await Index.load(plans);
    expect(idx.query({ status: "ready" }).every((i) => i.meta.status === "ready")).toBe(true);
    expect(idx.query({ text: "gl-0002 title" }).map((i) => i.meta.id)).toEqual(["GL-0002"]);
  });
});

describe("plan_state and plan_progress (epics)", () => {
  it("a childless container shows its own stored lifecycle (TE-0302)", async () => {
    writeItem("EM-0001", { type: "epic", status: "ready" });
    writeItem("EM-0002", { type: "epic", status: "draft" });
    writeItem("EM-0003", { type: "epic", status: "done" });
    writeItem("EM-0004", { type: "epic", status: "dropped" });
    writeItem("EM-0005", { type: "epic", status: "hold" });
    writeItem("EM-0006", { type: "epic", status: "waiting" });
    const idx = await Index.load(plans);
    expect(idx.planState("EM-0001")).toBe("ready"); // approved, no tasks yet
    expect(idx.get("EM-0001")!.plan_state).toBe("ready");
    expect(idx.planState("EM-0002")).toBe("draft");
    expect(idx.planState("EM-0003")).toBe("done");
    expect(idx.planState("EM-0004")).toBe("dropped");
    expect(idx.planState("EM-0005")).toBe("ready"); // hold sits on the ready phase
    expect(idx.planState("EM-0006")).toBe("in_progress"); // a flight status
  });

  it("draft → ready → in_progress → done as children appear, approve, run and finish", async () => {
    writeItem("PL-0001", { type: "epic", status: "draft" });
    let idx = await Index.load(plans);
    expect(idx.planState("PL-0001")).toBe("draft");
    expect(idx.get("PL-0001")!.plan_state).toBe("draft");
    expect(idx.planProgress("PL-0001")).toEqual({ done: 0, total: 0 });

    // a plan whose children are all drafts is still a draft itself
    writeItem("PL-0002", { parent: "PL-0001", status: "draft" });
    idx = await Index.load(plans);
    expect(idx.planState("PL-0001")).toBe("draft");
    expect(idx.planProgress("PL-0001")).toEqual({ done: 0, total: 1 });

    writeItem("PL-0002", { parent: "PL-0001", status: "ready" });
    idx = await Index.load(plans);
    expect(idx.planState("PL-0001")).toBe("ready");

    writeItem("PL-0002", { parent: "PL-0001", status: "in_progress" });
    idx = await Index.load(plans);
    expect(idx.planState("PL-0001")).toBe("in_progress");

    writeItem("PL-0002", { parent: "PL-0001", status: "done" });
    idx = await Index.load(plans);
    expect(idx.planState("PL-0001")).toBe("done");
    expect(idx.planProgress("PL-0001")).toEqual({ done: 1, total: 1 });
  });

  it("waiting and in_review parts count as in flight too", async () => {
    writeItem("IP-0001", { type: "epic" });
    writeItem("IP-0002", { parent: "IP-0001", status: "done" });
    writeItem("IP-0003", { parent: "IP-0001", status: "waiting" });
    writeItem("IP-0004", { parent: "IP-0001", status: "in_review" });
    const idx = await Index.load(plans);
    expect(idx.planState("IP-0001")).toBe("in_progress");
  });

  it("non-epics have no plan fields", async () => {
    const idx = await Index.load(plans);
    expect(idx.planState("GL-0001")).toBeUndefined();
    expect(idx.get("GL-0001")!.plan_state).toBeUndefined();
    expect(idx.planProgress("GL-0001")).toBeUndefined();
  });

  it("old epic files carrying plan_closed still load — the flag is ignored", async () => {
    writeItem("OLD-0001", { type: "epic", plan_closed: "true" });
    writeItem("OLD-0002", { type: "epic", plan_closed: "false" });
    writeItem("OLD-0003", { parent: "OLD-0001", status: "ready" });
    const idx = await Index.load(plans);
    // no parse error, no gate: the part is claimable and the state derives
    expect([...idx.invalidFiles.keys()].some((k) => k.includes("OLD-"))).toBe(false);
    expect(idx.get("OLD-0003")!.ready).toBe(true);
    expect(idx.planState("OLD-0001")).toBe("ready");
    expect(idx.planState("OLD-0002")).toBe("ready"); // childless: its stored status shows
  });

  it("nested: a plan isn't done until sub-plans and their parts finish", async () => {
    writeItem("PL-0010", { type: "epic" }); // plan A
    writeItem("PL-0011", { type: "epic", parent: "PL-0010" }); // sub-plan B
    writeItem("PL-0012", { parent: "PL-0011" }); // task T
    let idx = await Index.load(plans);
    expect(idx.planState("PL-0010")).toBe("ready"); // B not finished yet
    expect(idx.planState("PL-0011")).toBe("ready"); // T is ready to claim

    writeItem("PL-0012", { parent: "PL-0011", status: "done" });
    idx = await Index.load(plans);
    expect(idx.planState("PL-0011")).toBe("done");
    expect(idx.planState("PL-0010")).toBe("done");
    // progress counts non-epic descendants only — B isn't a part itself
    expect(idx.planProgress("PL-0010")).toEqual({ done: 1, total: 1 });
  });

  it("dropped and archived children count as finished", async () => {
    writeItem("PL-0020", { type: "epic" });
    writeItem("PL-0021", { parent: "PL-0020", status: "dropped" });
    writeItem("PL-0022", { parent: "PL-0020", status: "done", archived: "true" });
    const idx = await Index.load(plans);
    expect(idx.planState("PL-0020")).toBe("done");
    expect(idx.planProgress("PL-0020")).toEqual({ done: 2, total: 2 });
  });

  it("auto-done: every part and problem finished marks the plan done", async () => {
    writeItem("AD-0001", { type: "epic" });
    writeItem("AD-0002", { parent: "AD-0001", status: "done" });
    writeItem("AD-0003", { parent: "AD-0001", status: "dropped" });
    let idx = await Index.load(plans);
    expect(idx.planState("AD-0001")).toBe("done"); // the work is finished

    // an open problem under the plan blocks done
    writeItem("AD-0004", { type: "bug", found_by: "[AD-0002]" });
    idx = await Index.load(plans);
    expect(idx.planState("AD-0001")).toBe("ready");
    expect(idx.get("AD-0001")!.plan_problems).toEqual({ open: 1, done: 0 });

    // the problem finishing restores done
    writeItem("AD-0004", { type: "bug", status: "done", found_by: "[AD-0002]" });
    idx = await Index.load(plans);
    expect(idx.planState("AD-0001")).toBe("done");
  });

  it("a hand-done plan shows done, but a part back in flight reopens it", async () => {
    writeItem("AD-0010", { type: "epic" });
    writeItem("AD-0011", { type: "epic", parent: "AD-0010", status: "done" }); // done by hand
    writeItem("AD-0012", { parent: "AD-0011", status: "in_review" }); // can bounce back
    writeItem("AD-0013", { parent: "AD-0010", status: "done" });
    let idx = await Index.load(plans);
    // a part in flight beats the hand-set done — both levels show in_progress
    expect(idx.planState("AD-0011")).toBe("in_progress");
    expect(idx.planState("AD-0010")).toBe("in_progress");

    // the review resolving settles both levels — the hand-set done stands
    writeItem("AD-0012", { parent: "AD-0011", status: "ready" }); // idle leftover
    idx = await Index.load(plans);
    expect(idx.planState("AD-0011")).toBe("done"); // the verdict is honored
    expect(idx.planState("AD-0010")).toBe("done"); // and counts for the parent
  });

  it("a dropped plan derives dropped", async () => {
    writeItem("AD-0030", { type: "epic", status: "dropped" });
    writeItem("AD-0031", { parent: "AD-0030", status: "ready" });
    const idx = await Index.load(plans);
    expect(idx.planState("AD-0030")).toBe("dropped");
  });

  it("a dropped sub-plan counts as finished whatever its subtree holds", async () => {
    writeItem("AD-0020", { type: "epic" });
    writeItem("AD-0021", { type: "epic", parent: "AD-0020", status: "dropped" });
    writeItem("AD-0022", { parent: "AD-0021" }); // never finished — the drop already covered it
    writeItem("AD-0023", { parent: "AD-0020", status: "done" });
    const idx = await Index.load(plans);
    expect(idx.planState("AD-0020")).toBe("done");
  });

  it("a childless, non-dropped sub-epic is not finished (DE-0170)", async () => {
    writeItem("PL-0040", { type: "epic" });
    writeItem("PL-0041", { type: "epic", parent: "PL-0040" }); // empty sub-epic
    writeItem("PL-0042", { parent: "PL-0040", status: "done" });
    let idx = await Index.load(plans);
    // the empty sub-plan shows its own stored state, and the parent must
    // not auto-complete over it — a childless container is never finished
    expect(idx.planState("PL-0041")).toBe("ready");
    expect(idx.planState("PL-0040")).toBe("ready");

    // a dropped empty sub-epic still counts as finished
    writeItem("PL-0041", { type: "epic", parent: "PL-0040", status: "dropped" });
    idx = await Index.load(plans);
    expect(idx.planState("PL-0040")).toBe("done");
  });

  it("a parent cycle reports not done instead of hanging", async () => {
    writeItem("PL-0030", { type: "epic", parent: "PL-0031" });
    writeItem("PL-0031", { type: "epic", parent: "PL-0030" });
    const idx = await Index.load(plans);
    expect(idx.planState("PL-0030")).toBe("ready");
    expect(idx.planState("PL-0031")).toBe("ready");
    expect(idx.planProgress("PL-0030")).toEqual({ done: 0, total: 0 });
    // descendants() is cycle-safe too — each id appears once, the cycle just stops
    expect(idx.descendants("PL-0030").sort()).toEqual(["PL-0031"]);
  });

  it("descendants collects children recursively, self excluded", async () => {
    writeItem("PL-0040", { type: "epic" });
    writeItem("PL-0041", { type: "epic", parent: "PL-0040" });
    writeItem("PL-0042", { parent: "PL-0041" });
    writeItem("PL-0043", { parent: "PL-0040" });
    writeItem("PL-0044", {}); // unrelated
    const idx = await Index.load(plans);
    expect(idx.descendants("PL-0040").sort()).toEqual(["PL-0041", "PL-0042", "PL-0043"]);
    expect(idx.descendants("PL-0041")).toEqual(["PL-0042"]);
    expect(idx.descendants("PL-0044")).toEqual([]);
    expect(idx.descendants("PL-9999")).toEqual([]);
  });
});

describe("found_here and plan_problems", () => {
  it("counts a bug-type item and a bug-domain item, open and done, through parts", async () => {
    writeItem("FH-0001", { type: "epic" });
    writeItem("FH-0002", { parent: "FH-0001" });
    writeItem("FH-0003", { type: "bug", found_by: "[FH-0002]" });
    writeItem("FH-0004", { domains: "[bug]", status: "done", found_by: "[FH-0001]" });
    writeItem("FH-0005", { found_by: "[FH-0002]" }); // plain task: not a problem
    const idx = await Index.load(plans);
    expect(idx.get("FH-0002")!.found_here).toEqual([{ id: "FH-0003", status: "ready" }]);
    expect(idx.get("FH-0001")!.found_here).toEqual([{ id: "FH-0004", status: "done" }]);
    expect(idx.get("FH-0005")!.found_here).toEqual([]);
    expect(idx.get("FH-0001")!.plan_problems).toEqual({ open: 1, done: 1 });
    expect(idx.get("FH-0002")!.plan_problems).toBeUndefined();
    // the chip's expandable list — the same set, open first, dropped left out
    expect(idx.planProblemItems("FH-0001")).toEqual([
      { id: "FH-0003", title: "FH-0003 title", status: "ready" },
      { id: "FH-0004", title: "FH-0004 title", status: "done" },
    ]);
    expect(idx.planProblemItems("FH-0002")).toEqual([]);
  });
});

describe("idea state", () => {
  it("derives draft / ready / done / dropped from the idea's status and relates", async () => {
    writeItem("ID-0001", { type: "idea", status: "ready" });
    writeItem("ID-0002", { type: "idea", status: "ready" });
    writeItem("ID-0003", { type: "idea", status: "ready" });
    writeItem("ID-0004", { type: "idea", status: "draft" });
    writeItem("ID-0005", { type: "idea", status: "dropped" });
    writeItem("ID-0006", { type: "idea", status: "ready" });
    writeItem("ID-0010", { status: "done", relates: "[ID-0002]" });
    writeItem("ID-0011", { status: "ready", relates: "[ID-0002, ID-0004]" });
    writeItem("ID-0012", { status: "done", relates: "[ID-0003]" });
    writeItem("ID-0013", { status: "dropped", relates: "[ID-0003, ID-0006]" });
    writeItem("ID-0014", { status: "done", relates: "[ID-0006]", archived: "true" });
    const idx = await Index.load(plans);
    expect(idx.get("ID-0001")!.idea_state).toBe("ready"); // nothing names it yet
    expect(idx.get("ID-0002")!.idea_state).toBe("ready"); // a referrer is still open
    expect(idx.get("ID-0003")!.idea_state).toBe("done"); // every live referrer is done
    expect(idx.get("ID-0004")!.idea_state).toBe("draft"); // its own status wins
    expect(idx.get("ID-0005")!.idea_state).toBe("dropped");
    // ID-0006: only dropped and archived referrers — nothing live counts
    expect(idx.get("ID-0006")!.idea_state).toBe("ready");
    expect(idx.get("ID-0010")!.idea_state).toBeUndefined();
    expect(idx.get("ID-0002")!.idea_refs).toEqual(["ID-0010", "ID-0011"]);
    expect(idx.get("ID-0003")!.idea_refs).toEqual(["ID-0012", "ID-0013"]);
    expect(idx.get("ID-0001")!.idea_refs).toEqual([]);
    expect(idx.get("ID-0010")!.idea_refs).toBeUndefined();
    expect(idx.query({ type: "idea", idea_state: "ready" }).map((i) => i.meta.id)).toEqual(["ID-0001", "ID-0002", "ID-0006"]);
    expect(idx.query({ type: "idea", idea_state: "done" }).map((i) => i.meta.id)).toEqual(["ID-0003"]);
    expect(idx.query({ type: "idea", idea_state: "draft" }).map((i) => i.meta.id)).toEqual(["ID-0004"]);
  });

  it("done beats draft: a draft idea whose live referrers are all done is done", async () => {
    writeItem("ID-0020", { type: "idea", status: "draft" });
    writeItem("ID-0021", { type: "idea", status: "draft" });
    writeItem("ID-0022", { status: "done", relates: "[ID-0020]" });
    writeItem("ID-0023", { status: "done", relates: "[ID-0020]" });
    writeItem("ID-0024", { status: "dropped", relates: "[ID-0020]" }); // dropped doesn't count either way
    writeItem("ID-0025", { status: "done", relates: "[ID-0021]" });
    writeItem("ID-0026", { status: "ready", relates: "[ID-0021]" }); // a live referrer still open
    const idx = await Index.load(plans);
    expect(idx.get("ID-0020")!.idea_state).toBe("done"); // 3 done referrers
    expect(idx.get("ID-0021")!.idea_state).toBe("draft"); // open work left — still a draft
  });

  it("an epic referrer counts through its leaf tasks", async () => {
    writeItem("ID-0030", { type: "idea", status: "ready" });
    writeItem("ID-0031", { type: "idea", status: "ready" });
    writeItem("ID-0032", { type: "idea", status: "ready" });
    // EP-0001 relates the idea; its two leaf tasks carry the progress
    writeItem("EP-0001", { type: "epic", status: "ready", relates: "[ID-0030]" });
    writeItem("EP-0002", { parent: "EP-0001", status: "done" });
    writeItem("EP-0003", { parent: "EP-0001", status: "ready" });
    // EP-0010: every leaf finished → the idea shows done
    writeItem("EP-0010", { type: "epic", status: "ready", relates: "[ID-0031]" });
    writeItem("EP-0011", { parent: "EP-0010", status: "done" });
    writeItem("EP-0012", { parent: "EP-0010", status: "dropped" }); // dropped leaf: no count
    // EP-0020 dropped → its leaves count nothing
    writeItem("EP-0020", { type: "epic", status: "dropped", relates: "[ID-0032]" });
    writeItem("EP-0021", { parent: "EP-0020", status: "ready" });
    // EP-0030 relates nothing but has its own idea inside the subtree — no effect
    writeItem("EP-0030", { type: "epic", status: "ready" });
    const idx = await Index.load(plans);
    expect(idx.get("ID-0030")!.idea_progress).toEqual({ done: 1, total: 2 });
    expect(idx.get("ID-0030")!.idea_state).toBe("ready");
    expect(idx.get("ID-0031")!.idea_progress).toEqual({ done: 1, total: 1 });
    expect(idx.get("ID-0031")!.idea_state).toBe("done");
    expect(idx.get("ID-0032")!.idea_progress).toEqual({ done: 0, total: 0 });
    expect(idx.get("ID-0032")!.idea_state).toBe("ready");
    // idea_refs still names the referrers themselves, not their leaves
    expect(idx.get("ID-0030")!.idea_refs).toEqual(["EP-0001"]);
  });
});

describe("discussion state", () => {
  it("derives ready / done from relates, own status wins", async () => {
    writeItem("DC-0001", { type: "discussion", status: "ready" });
    writeItem("DC-0002", { type: "discussion", status: "ready" });
    writeItem("DC-0003", { type: "discussion", status: "ready" });
    writeItem("DC-0004", { type: "discussion", status: "ready" });
    writeItem("DC-0005", { type: "discussion", status: "draft" });
    writeItem("DC-0006", { type: "discussion", status: "dropped" });
    writeItem("DC-0007", { type: "discussion", status: "ready" });
    writeItem("DC-0010", { status: "ready", relates: "[DC-0002]" });
    writeItem("DC-0011", { status: "in_progress", relates: "[DC-0003]" });
    writeItem("DC-0012", { status: "done", relates: "[DC-0004]" });
    writeItem("DC-0013", { status: "in_review", relates: "[DC-0007]" });
    const idx = await Index.load(plans);
    expect(idx.get("DC-0001")!.idea_state).toBe("ready"); // nothing names it yet
    expect(idx.get("DC-0002")!.idea_state).toBe("ready"); // a ready referrer — still just ready
    expect(idx.get("DC-0003")!.idea_state).toBe("ready"); // a referrer being worked — sources don't track progress
    expect(idx.get("DC-0004")!.idea_state).toBe("done"); // every live referrer is done
    expect(idx.get("DC-0005")!.idea_state).toBe("draft"); // its own status wins
    expect(idx.get("DC-0006")!.idea_state).toBe("dropped");
    expect(idx.get("DC-0007")!.idea_state).toBe("ready"); // in_review is live work, not done
    expect(idx.get("DC-0002")!.idea_refs).toEqual(["DC-0010"]);
    expect(idx.query({ type: "discussion", idea_state: "ready" }).map((i) => i.meta.id)).toEqual([
      "DC-0001",
      "DC-0002",
      "DC-0003",
      "DC-0007",
    ]);
    expect(idx.get("DC-0010")!.idea_state).toBeUndefined();
  });
});

describe("500-item fixture", () => {
  it("loads within a budget that scales with machine load", async () => {
    const big = mkdtempSync(join(tmpdir(), "te-big-"));
    const bp = join(big, ".teamengage", "items", "GL");
    mkdirSync(bp, { recursive: true });
    for (let i = 1; i <= 500; i++) {
      const id = `GL-${String(i).padStart(4, "0")}`;
      const dep = i > 1 ? `depends_on: [GL-${String(i - 1).padStart(4, "0")}]\n` : "";
      writeFileSync(
        join(bp, `${id}.md`),
        `---\nid: ${id}\ntype: task\ntitle: "item ${i}"\nstatus: ${i === 1 ? "done" : "ready"}\n${dep}priority: 2\nversion: 1\n---\n\n## Summary\nx\n`,
      );
    }
    // Baseline probe: file-read + YAML-parse work like a small load, but
    // independent of Index.load. Its wall time tracks how loaded this
    // machine is right now, so the budget stretches under the parallel
    // suite instead of flaking (a fixed 300ms bound failed under full-
    // suite load). Measured before and after the loads: a contention
    // spike that starts mid-run still raises the budget.
    const probeDir = join(big, "probe");
    mkdirSync(probeDir, { recursive: true });
    const probeDoc = 'id: P-0001\ntitle: "probe"\nstatus: ready\n';
    for (let i = 0; i < 40; i++) writeFileSync(join(probeDir, `p${i}.md`), probeDoc);
    const probe = () => {
      const p0 = performance.now();
      for (let i = 0; i < 40; i++) YAML.parse(readFileSync(join(probeDir, `p${i}.md`), "utf8"));
      return performance.now() - p0;
    };
    const probeBefore = probe();
    // best-of-3: file-cache warm, less sensitive to parallel-suite CPU contention
    let ms = Infinity;
    let idx!: Index;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      idx = await Index.load(join(big, ".teamengage"));
      ms = Math.min(ms, performance.now() - t0);
    }
    const budget = Math.max(300, Math.max(probeBefore, probe()) * 30);
    expect(idx.items.size).toBe(500);
    expect(idx.get("GL-0002")!.blocked).toBe(false);
    expect(idx.get("GL-0500")!.blocked).toBe(true);
    expect(ms).toBeLessThan(budget);
    rmSync(big, { recursive: true, force: true });
  });
});

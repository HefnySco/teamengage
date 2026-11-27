import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "../../scripts/fake-workspace.js";
import { resolveWorkspace } from "../../src/core/config/config.js";
import { Index } from "../../src/core/index/index.js";
import { validate } from "../../src/core/validate/validate.js";
import { scanTaskTree, sectionBody } from "../../src/core/files/source.js";
import { parseChecks } from "../../src/core/files/markdown.js";
import { parseTouches } from "../../src/core/index/overlap.js";
import { loadPlaybooks, playbookFindings } from "../../src/core/ops/playbook.js";
import { Job } from "../../src/core/ops/job.js";
import { scanFolder } from "../../src/import/scan.js";
import { planImport } from "../../src/import/import.js";
import { readTeTag } from "../../src/core/files/source.js";
import YAML from "yaml";

/**
 * TE-0262 (A2): the fake-workspace generator. The checks mirror the task's
 * acceptance: same-seed runs are byte-identical, the folder loads through the
 * real machinery with no validation error, every type and status is present,
 * and npm test stays green.
 */

const TYPES = ["task", "bug", "spike", "epic", "idea", "feature", "discussion"];
const STATUSES = ["draft", "ready", "in_progress", "in_review", "done", "dropped", "hold", "waiting"];

function writeTree(dir: string, files: Map<string, string>) {
  for (const [rel, content] of files) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
}

/** every file under dir, as rel-path → bytes (diff -r equivalent) */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(p.slice(dir.length + 1), readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out;
}

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "te-fake-ws-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("fake-workspace generator", () => {
  it("two runs with the same seed give identical trees; a different seed differs", () => {
    const a = generate({ seed: 7, size: "small" });
    const b = generate({ seed: 7, size: "small" });
    expect(a.size).toBe(b.size);
    for (const [k, v] of a) expect(b.get(k)).toBe(v);
    const c = generate({ seed: 8, size: "small" });
    expect([...a.entries()].some(([k, v]) => c.get(k) !== v)).toBe(true);
  });

  it("writes byte-identical folders on disk (diff -r is empty)", () => {
    const d1 = join(tmp, "w1");
    const d2 = join(tmp, "w2");
    writeTree(d1, generate({ seed: 42, size: "small" }));
    writeTree(d2, generate({ seed: 42, size: "small" }));
    expect(snapshot(d1)).toEqual(snapshot(d2));
  });

  describe.each([["small"], ["large"]] as const)("%s workspace", (size) => {
    let root: string;
    let index: Index;
    beforeAll(async () => {
      root = join(tmp, `ws-${size}`);
      writeTree(root, generate({ seed: 7, size }));
      index = await Index.load(join(root, ".teamengage"));
    });

    it("resolves as an overlay workspace with two projects", () => {
      const ws = resolveWorkspace(root, { home: join(tmp, "nohome") });
      expect(ws.config.mode).toBe("overlay");
      expect(Object.keys(ws.config.projects)).toEqual(["alpha", "beta"]);
    });

    it("loads with no invalid files, duplicates or cycles, and no error findings", () => {
      expect([...index.invalidFiles.values()]).toEqual([]);
      expect(index.duplicates).toEqual([]);
      expect(index.cycles).toEqual([]);
      const errors = validate(index, { webDir: null }).filter((f) => f.severity === "error");
      expect(errors).toEqual([]);
    });

    it("covers every type and every status and flag", () => {
      const metas = [...index.items.values()].map((i) => i.meta);
      for (const t of TYPES) expect(metas.some((m) => m.type === t)).toBe(true);
      for (const s of STATUSES) expect(metas.some((m) => m.status === s)).toBe(true);
      // flags: archived + an open ask (human question) + a peer question
      expect(metas.some((m) => m.archived)).toBe(true);
      expect(metas.some((m) => m.question && !m.question.to)).toBe(true);
      expect(metas.some((m) => m.question?.to === "peer")).toBe(true);
      // relations: a depends_on chain, parents, relates, found_by, tiers
      expect(metas.some((m) => (m.depends_on?.length ?? 0) > 0)).toBe(true);
      expect(metas.some((m) => m.parent)).toBe(true);
      expect(metas.some((m) => (m.relates?.length ?? 0) > 0)).toBe(true);
      expect(metas.some((m) => (m.found_by?.length ?? 0) > 0)).toBe(true);
      for (const t of ["light", "standard", "heavy"]) expect(metas.some((m) => m.tier === t)).toBe(true);
      // decisions and lessons exist as state files
      expect(index.decisions.size).toBeGreaterThan(0);
    });

    it("every task file is tagged to a live item; no untracked .md outside ignore", async () => {
      const ws = resolveWorkspace(root, { home: join(tmp, "nohome") });
      const scan = await scanTaskTree(root, ws.config.ignore);
      expect(scan.untracked).toEqual([]);
      for (const id of scan.tagged.keys()) expect(index.items.has(id)).toBe(true);
    });

    it("te import plans zero items and zero ambiguities", async () => {
      const ws = resolveWorkspace(root, { home: join(tmp, "nohome") });
      let files = await scanFolder(root);
      const ignore = ws.config.ignore.map((g) => new RegExp(g.replace(/\*/g, ".*")));
      files = files.filter((f) => !ignore.some((r) => r.test(f.path)));
      const existingSources = new Set<string>();
      for (const f of files) if (readTeTag(f.content)) existingSources.add(f.path);
      const plan = planImport(files, {
        prefix: "FA",
        existingIds: index.items.keys(),
        existingSources,
      });
      expect(plan.items).toEqual([]);
      expect(plan.ambiguities).toEqual([]);
    });

    it("every task-file check names a repo inside its Touches (daemon check findings)", () => {
      for (const it of index.items.values()) {
        if (!it.meta.source) continue;
        const text = readFileSync(join(root, it.meta.source), "utf8");
        const checks = parseChecks(sectionBody(text, "Checks"));
        const repos = new Set(parseTouches(text).map((t) => t.repo));
        for (const c of checks) expect(repos.has(c.repo ?? "")).toBe(true);
      }
    });

    it("the ops playbook parses clean and the job file is a valid job", () => {
      const ws = resolveWorkspace(root, { home: join(tmp, "nohome") });
      const loaded = loadPlaybooks(root);
      expect(loaded).toHaveLength(1);
      expect(playbookFindings(loaded, ws.config.targets)).toEqual([]);
      const jobDir = join(root, ".teamengage", "ops", "jobs", "fakebox");
      for (const name of readdirSync(jobDir)) {
        const job = Job.parse(YAML.parse(readFileSync(join(jobDir, name), "utf8")));
        expect(job.playbook).toBe("fake-update");
        expect(job.playbook_sha256).toBe(loaded[0].sha256);
      }
    });
  });

  it("large size writes more items than small", () => {
    const count = (m: Map<string, string>) =>
      [...m.keys()].filter((k) => k.startsWith(".teamengage/items/")).length;
    expect(count(generate({ seed: 7, size: "large" }))).toBeGreaterThan(
      count(generate({ seed: 7, size: "small" })),
    );
  });
});

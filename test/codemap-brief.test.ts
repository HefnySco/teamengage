import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime, DaemonCtx } from "../src/daemon/server/context.js";
import { briefReply } from "../src/mcp/tools/read.js";

/**
 * TE-0751 / GF4: a touched repo with a graphify-out/graph.json adds a
 * `code map` block to the brief — main symbols in the touched files,
 * their callers outside Touches and the test files that call them,
 * capped at ~15 lines with the full list behind more=codemap. With no
 * graph the brief is byte-identical to before the change.
 */

let home: string;
let root: string;
let plans: string;
let ops: WorkspaceOps;
let ctx: DaemonCtx;
let graphFile: string;

const node = (id: string, file: string, line: number, label = id) => ({
  id,
  label,
  source_file: file,
  source_location: `L${line}`,
  _callable: true,
});
const call = (source: string, target: string, file: string, line: number) => ({
  source,
  target,
  relation: "calls",
  source_file: file,
  source_location: `L${line}`,
});

const writeItem = (id: string, touches: string) => {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: "${id} title"\nstatus: ready\npriority: 2\nversion: 1\ncreated: 2026-10-01\ndomains: [teamengage]\n---\n\n## Summary\na task\n\n**Touches:** ${touches}\n\n## Acceptance\n- [ ] it works\n`,
  );
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-codemap-brief-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nrepos:\n  - mapped\n  - plain\n",
  );
  for (const a of [["init", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) {
    execFileSync("git", a, { cwd: plans });
  }

  // the graphed repo: 8 symbols in the touched file — enough that the
  // default block folds and more=codemap shows the rest
  const mapped = join(root, "mapped");
  mkdirSync(join(mapped, "graphify-out"), { recursive: true });
  graphFile = join(mapped, "graphify-out", "graph.json");
  const nodes = [node("f1", "src/core/foo.ts", 1, "foo.ts")];
  const links = [];
  for (let i = 1; i <= 8; i++) {
    nodes.push(node(`s${i}`, "src/core/foo.ts", i * 10, `sym${i}`));
  }
  nodes.push(
    node("u1", "src/web/ui.ts", 7, "epsilon"),
    node("u2", "src/api/handler.ts", 3, "zeta"),
    node("u3", "src/core/foo.test.ts", 4, "testfoo"),
    node("u4", "tests/integration.test.ts", 6, "inttest"),
  );
  links.push(
    call("u1", "s1", "src/web/ui.ts", 30),
    call("u2", "s1", "src/api/handler.ts", 12),
    call("u3", "s2", "src/core/foo.test.ts", 8),
    call("u4", "s3", "tests/integration.test.ts", 20),
  );
  // sym1 is the most-called — it leads the symbol list
  writeFileSync(graphFile, JSON.stringify({ nodes, links }));

  // the plain repo exists but has no graphify-out
  mkdirSync(join(root, "plain", "src"), { recursive: true });

  writeItem("WS-0100", "mapped: src/core/**");
  writeItem("WS-0101", "plain: src/**");

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ops = new WorkspaceOps({ ws, store } as WorkspaceRuntime, new SessionRegistry("test"), undefined, home);
  ctx = { home } as DaemonCtx;
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

const briefLines = async (id: string, more?: string) =>
  (await briefReply(ops, ctx, await ops.brief(id), more)).lines;

describe("brief code map block (TE-0751)", () => {
  it("a touched repo with a graph adds a capped code map block", async () => {
    const b = await ops.brief("WS-0100");
    expect(b.code_map).toHaveLength(1);
    expect(b.code_map![0].repo).toBe("mapped");
    expect(b.code_map![0].symbols.map((s) => s.name)).toContain("sym1");

    const lines = await briefLines("WS-0100");
    const text = lines.join("\n");
    expect(text).toContain("code map mapped (graphify):");
    expect(text).toContain("src/core/foo.ts:10 sym1");
    // callers outside Touches — the test file is a test, not a caller line
    expect(text).toContain("src/api/handler.ts:12→sym1");
    expect(text).toContain("src/web/ui.ts:30→sym1");
    expect(text).toContain("tests/integration.test.ts");
    // the block itself stays within ~15 lines: it is the last block, so
    // count from its header to the end of the reply
    const start = lines.findIndex((l) => l.startsWith("code map "));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(lines.length - start).toBeLessThanOrEqual(15);
    // 8 symbols > the 6-entry share — the fold names more=codemap
    expect(text).toContain("more=codemap");
  });

  it("more=codemap prints the full list", async () => {
    const lines = await briefLines("WS-0100", "codemap");
    const text = lines.join("\n");
    for (let i = 1; i <= 8; i++) {
      expect(text).toContain(`src/core/foo.ts:${i * 10} sym${i}`);
    }
    expect(text).toContain("callers outside touches:");
    expect(text).toContain("tests:");
  });

  it("a repo with no graph.json adds nothing — the brief is unchanged", async () => {
    const b = await ops.brief("WS-0101");
    expect(b.code_map).toBeUndefined();
    const lines = await briefLines("WS-0101");
    expect(lines.join("\n")).not.toContain("code map");
  });

  it("removing graph.json reproduces the no-graph brief byte for byte", async () => {
    const withGraph = await briefLines("WS-0100");
    renameSync(graphFile, `${graphFile}.bak`);
    try {
      const noGraph = await briefLines("WS-0100");
      expect(noGraph.join("\n")).not.toContain("code map");
      // the codemap block is the last block — everything before it must
      // equal the no-graph reply line for line
      const start = withGraph.findIndex((l) => l.startsWith("code map "));
      expect(start).toBeGreaterThanOrEqual(0);
      const blockLines = withGraph.slice(start);
      expect(blockLines.length).toBeLessThanOrEqual(15);
      expect(withGraph.slice(0, start)).toEqual(noGraph);
    } finally {
      renameSync(`${graphFile}.bak`, graphFile);
    }
  });
});

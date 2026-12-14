import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Index } from "../src/core/index/index.js";
import { validate } from "../src/core/validate/validate.js";
import { scanTaskTree } from "../src/core/files/source.js";
import { findView, renderView } from "../src/core/pack/view.js";
import { expandFrom, expandTo, typeSpec } from "../src/core/pack/load.js";
import { transition, type Action, type Actor, type TransitionCtx } from "../src/core/state/machine.js";
import { PACK, type Status } from "../src/core/model/index.js";
import type { Claim } from "../src/core/model/claim.js";

/**
 * TE-0753: the workspace skills board view — <task folder>/skills/<name>/
 * SKILL.md files (TE-0746) index as read-only `skill` document nodes and
 * list on the pack's `skills` view. Pack data only — no kernel change.
 */

const NOW = "2026-12-14T12:00:00Z";
const AGENT: Actor = { kind: "agent", session: "devin@desktop#aaaa", machine: "desktop" };
const HUMAN: Actor = { kind: "human", session: "human", machine: "desktop" };

function skillDoc(name: string, description: string, extra = ""): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n# ${name}\n\nBody text.\n`;
}

let root: string;
let index: Index;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "te-skills-view-"));
  mkdirSync(join(root, ".teamengage"), { recursive: true });
  mkdirSync(join(root, "skills", "de-connect"), { recursive: true });
  mkdirSync(join(root, "skills", "graphify"), { recursive: true });
  mkdirSync(join(root, "main"), { recursive: true });
  writeFileSync(
    join(root, ".teamengage", "workspace.yaml"),
    "name: skills-ws\nprefix: SW\nplans: .teamengage\nmode: overlay\ncommit: false\nprojects:\n  main: { prefix: MW }\n",
  );
  writeFileSync(
    join(root, "skills", "de-connect", "SKILL.md"),
    skillDoc(
      "de-connect",
      "Connect to the DroneEngage Pi hosts over SSH.",
      "allowed-tools: [Bash, Read]\ntriggers: [ssh, pi]\nargument-hint: <host>\nmodel: sonnet\n",
    ),
  );
  writeFileSync(
    join(root, "skills", "graphify", "SKILL.md"),
    skillDoc("graphify", "Turn any input into a persistent knowledge graph.", "allowed-tools: [Bash]\n"),
  );
  // an untracked task file outside skills/ — proves the scan ran and that
  // only the skills/ tree is exempt
  writeFileSync(join(root, "main", "TASK-99-note.md"), "# a note\n\nno te tag\n");
  index = await Index.load(join(root, ".teamengage"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("workspace skills as board nodes (TE-0753)", () => {
  it("indexes one skill node per SKILL.md with id, name and description", () => {
    const de = index.items.get("de-connect");
    const gf = index.items.get("graphify");
    expect(de?.meta.type).toBe("skill");
    expect(gf?.meta.type).toBe("skill");
    expect((de?.meta as Record<string, unknown>).name).toBe("de-connect");
    expect((de?.meta as Record<string, unknown>).description).toBe(
      "Connect to the DroneEngage Pi hosts over SSH.",
    );
    expect((gf?.meta as Record<string, unknown>).name).toBe("graphify");
    expect((gf?.meta as Record<string, unknown>).description).toBe(
      "Turn any input into a persistent knowledge graph.",
    );
    // the extra SKILL.md frontmatter keys ride along as stored fields
    expect((de?.meta as Record<string, unknown>)["allowed-tools"]).toEqual(["Bash", "Read"]);
    expect(index.invalidFiles.size).toBe(0);
  });

  it("the skills view lists the nodes with name and description columns", () => {
    const packs = index.loadedPacks();
    const resolved = findView(packs, "skills");
    expect(resolved).toBeDefined();
    const answer = renderView(index, packs, resolved!, {});
    const rows = (answer.data as { rows?: Array<{ id: string; values?: Record<string, unknown> }> }).rows ?? [];
    expect(rows.map((r) => r.id).sort()).toEqual(["de-connect", "graphify"]);
    const de = rows.find((r) => r.id === "de-connect")!;
    expect(de.values?.name).toBe("de-connect");
    expect(de.values?.description).toBe("Connect to the DroneEngage Pi hosts over SSH.");
  });

  it("skill nodes cannot be claimed and no transition moves their status", () => {
    const spec = typeSpec(PACK, "skill");
    expect(spec?.claimable).toBe(false);
    expect(spec?.source).toBe(true);

    // the indexed document node carries the real meta — the skill type
    // is pack-declared, so ItemMeta.parse admits it like any other type
    const m = index.items.get("de-connect")!.meta;
    expect(m.type).toBe("skill");
    expect(m.status).toBe("draft");
    const claim: Claim = {
      item: "de-connect",
      holder: "devin@desktop#aaaa",
      actor: "agent",
      machine: "desktop",
      targets: [],
      claimed_at: NOW,
      last_seen: NOW,
    };
    const ctx: TransitionCtx = { now: NOW, depsDone: true };
    expect(() =>
      transition(m, { type: "claim", claim } as Action, AGENT, ctx, PACK),
    ).toThrow();
    expect(() => transition(m, { type: "drop", reason: "x" } as Action, HUMAN, ctx, PACK)).toThrow();
    expect(() => transition(m, { type: "complete" } as Action, HUMAN, ctx, PACK)).toThrow();

    // structurally: no transition row a skill admits lands it off draft
    for (const e of PACK.transitions) {
      if (e.types !== undefined && !e.types.includes("skill")) continue;
      if (!expandFrom(e.from, PACK.statusIds, PACK.terminal).has("draft" as Status)) continue;
      for (const to of expandTo(e) ?? []) {
        expect(to, `${e.action} moves a skill to '${to}'`).toBe("draft");
      }
    }
  });

  it("skills/ never scans as task files — no untracked finding", async () => {
    const scan = await scanTaskTree(root);
    expect(scan.untracked.some((p) => p.startsWith("skills/"))).toBe(false);
    expect(scan.untracked).toContain("main/TASK-99-note.md");
  });

  it("te validate reports nothing for the skill files", () => {
    const findings = validate(index, { webDir: null });
    const skillFindings = findings.filter(
      (f) => f.path?.includes("/skills/") || ["de-connect", "graphify"].includes(f.item ?? ""),
    );
    expect(skillFindings).toEqual([]);
  });
});

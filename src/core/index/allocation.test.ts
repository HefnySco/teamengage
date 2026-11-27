import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, rmSync as rm } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Index } from "./index.js";

/**
 * TE-0273 / B6 — resource admission. A fake workspace defines rpi5
 * (RS-0001, exclusive) and an Android phone (RS-0002, capacity 2) as
 * reusable resource nodes; live claims on work naming them through the
 * pack's allocating relation become capacity allocations.
 */

let dir: string;
let plans: string;

function writeItem(id: string, fields: Record<string, string> = {}, body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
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
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  writeFileSync(join(plans, "items", prefix, `${id}.md`), `---\n${fm}\n---\n\n${body}`);
}

function writeClaim(id: string, holder = "devin@mhefnyDT#9cbc") {
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "claims", `${id}.yaml`),
    `item: ${id}\nholder: ${holder}\nactor: agent\nmachine: mhefnyDT\nclaimed_at: t\nlast_seen: t\n`,
  );
}

function dropClaim(id: string) {
  rm(join(plans, "claims", `${id}.yaml`), { force: true });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "te-alloc-"));
  plans = join(dir, ".teamengage");
  // rpi5 — one slot; serial/reachability stay plain node frontmatter, not kernel fields
  writeItem("RS-0001", {
    type: "resource",
    title: '"rpi5"',
    serial: '"0xA1"',
    reachability: '"lan"',
    capability: '"hailo8"',
  });
  // an Android phone — two slots
  writeItem("RS-0002", { type: "resource", title: '"android-phone"', capacity: "2" });
  writeItem("WS-0001", { uses: "[RS-0001]" });
  writeItem("WS-0002", { uses: "[RS-0001]" });
  writeItem("WS-0003", { uses: "[RS-0002]" });
  writeItem("WS-0004", { uses: "[RS-0002]" });
  writeItem("WS-0005", { uses: "[RS-0002]" });
  writeItem("WS-0006", { uses: "[GL-9999]" }); // names a missing node
  writeItem("WS-0007", { uses: "[WS-0006]" }); // names a non-resource node
  writeItem("WS-0008", { uses: "[other:RS-0001]" }); // foreign resource — admits on its own machine
  writeItem("WS-0009"); // no resource use
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("resource admission (TE-0273 / B6)", () => {
  it("a resource node is never ready work; local facts stay plain frontmatter", async () => {
    const idx = await Index.load(plans);
    const node = idx.get("RS-0001")!;
    expect(node.ready).toBe(false);
    expect(idx.readyItems().map((i) => i.meta.id)).not.toContain("RS-0001");
    const meta = node.meta as Record<string, unknown>;
    expect(meta.serial).toBe("0xA1");
    expect(meta.reachability).toBe("lan");
    expect(meta.capability).toBe("hailo8");
  });

  it("a live claim allocates a slot; the refusal names the resource, the rule and the holder", async () => {
    writeClaim("WS-0001");
    const idx = await Index.load(plans);
    expect(idx.get("RS-0001")!.allocations).toEqual(["WS-0001"]);
    const res = idx.resourceAdmission(idx.get("WS-0002")!.meta);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/RS-0001/);
    expect(res.reason).toMatch(/"rpi5"/);
    expect(res.reason).toMatch(/capacity 1/);
    expect(res.reason).toMatch(/WS-0001/);
    expect(res.reason).toMatch(/devin@mhefnyDT#9cbc/);
    dropClaim("WS-0001");
  });

  it("the claimant's own slot is not counted — a re-claim admits (except_item)", async () => {
    writeClaim("WS-0001");
    const idx = await Index.load(plans);
    expect(idx.resourceAdmission(idx.get("WS-0001")!.meta, "WS-0001").ok).toBe(true);
    dropClaim("WS-0001");
  });

  it("capacity 2 admits two claims; a third is refused", async () => {
    const before = await Index.load(plans);
    expect(before.resourceAdmission(before.get("WS-0003")!.meta).ok).toBe(true);
    writeClaim("WS-0003");
    writeClaim("WS-0004");
    const idx = await Index.load(plans);
    expect(idx.get("RS-0002")!.allocations.sort()).toEqual(["WS-0003", "WS-0004"]);
    const res = idx.resourceAdmission(idx.get("WS-0005")!.meta);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/RS-0002/);
    expect(res.reason).toMatch(/capacity 2/);
    dropClaim("WS-0003");
    dropClaim("WS-0004");
  });

  it("release, acceptance or rejection frees the allocation — no claim file, no slot", async () => {
    writeClaim("WS-0001");
    let idx = await Index.load(plans);
    expect(idx.resourceAdmission(idx.get("WS-0002")!.meta).ok).toBe(false);
    // the claim file is what holds the slot — the transitions that delete it
    // (release, withdraw, accept, reject, handoff) free the allocation
    dropClaim("WS-0001");
    idx = await Index.load(plans);
    expect(idx.get("RS-0001")!.allocations).toEqual([]);
    expect(idx.resourceAdmission(idx.get("WS-0002")!.meta).ok).toBe(true);
  });

  it("missing, non-resource and foreign refs are not resource holds", async () => {
    writeClaim("WS-0001");
    const idx = await Index.load(plans);
    expect(idx.resourceAdmission(idx.get("WS-0006")!.meta).ok).toBe(true); // missing node
    expect(idx.resourceAdmission(idx.get("WS-0007")!.meta).ok).toBe(true); // non-resource node
    expect(idx.resourceAdmission(idx.get("WS-0008")!.meta).ok).toBe(true); // foreign ref
    dropClaim("WS-0001");
  });
});

#!/usr/bin/env node
/**
 * test/e2e/brainstorm.ts — the K10 third-pack e2e (TE-0400).
 *
 * A fixture workspace whose `packs:` names only `brainstorm` boots its own
 * daemon on the pack (the workspace's packs: line picks the module pack —
 * TE-0420, no TE_PACK_PATH) and drives one spark through the lifecycle on
 * the pack's own vocabulary — sparked → floated → weighing → on_the_table
 * → kept — with no kernel code added.
 * run.ts spawns this file as a step; standalone:
 *   TEAMENGAGE_HOME=$(mktemp -d)/bs node --experimental-strip-types test/e2e/brainstorm.ts
 */

import { existsSync as _existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Agent,
  fail as _fail,
  guardHome,
  startDaemon,
  te,
} from "./harness.ts";

// TE-0420: no TE_PACK_PATH — the daemon and the `te` CLI derive the
// module pack from the workspace's packs: line through the scratch
// home's workspace registry

const home = guardHome();
const teDir = join(home, ".teamengage");
const ws = join(home, "ws");

const out = (s: string) => process.stdout.write(`[bs] ${s}\n`);

function expect(cond: unknown, why: string): void {
  if (!cond) throw new Error(why);
}

async function main(): Promise<number> {
  // ---- the fixture workspace: one workspace.yaml names the pack ----
  mkdirSync(join(ws, ".teamengage"), { recursive: true });
  mkdirSync(teDir, { recursive: true });
  writeFileSync(
    join(ws, ".teamengage", "workspace.yaml"),
    [
      "name: bs_ws",
      "prefix: BS",
      "packs: [brainstorm]",
      "# keep the timed sweeps still — the run must not depend on a timer",
      'auto_accept_after: "9999h"',
      'auto_release_after: "0"',
      'peer_answer_after: "9999h"',
      "",
    ].join("\n"),
  );
  writeFileSync(join(teDir, "machine.yaml"), "name: bs-e2e\n");
  writeFileSync(join(teDir, "workspaces.yaml"), `workspaces:\n  bs_ws:\n    root: ${ws}\n`);

  // TE-0421: the workspace's own copy declares display labels for the
  // kernel action ids. The wire action names stay claim/submit/review.
  const shipped = fileURLToPath(new URL("../../src/packs/brainstorm/pack.yaml", import.meta.url));
  const packText = readFileSync(shipped, "utf8");
  const withLabels = packText.replace(
    "ui:\n  action_groups:",
    "ui:\n  actions: {claim: weigh, submit: table, review: judge, accept: keep}\n  action_groups:",
  );
  expect(withLabels !== packText, "brainstorm pack ui block did not take the action labels");
  mkdirSync(join(ws, "packs", "brainstorm"), { recursive: true });
  writeFileSync(join(ws, "packs", "brainstorm", "pack.yaml"), withLabels);

  const daemon = await startDaemon(home);
  try {
    // ---- sessions ----
    const h1 = await Agent.hello(daemon.url, {
      agent: "bs-coder",
      tier: "standard",
      model: "bs-coder-model",
    });
    const coder = h1.agent;
    out(`hello → ${h1.text.split("\n")[1]}`);

    // ---- propose a spark: it lands at `sparked`, the pack's draft ----
    const p = await coder.call("propose", undefined, {
      items: [
        {
          type: "spark",
          title: "Weigh a fake idea",
          summary: "An invented spark for the third-pack e2e — no real system.",
          acceptance: ["the spark lands kept"],
          // TE-0422: the pack's declared node sections fill from the draft
          sections: { Options: "- fake alpha\n- fake beta" },
          domains: ["weigh"],
          tier: "standard",
          touches: ["bs_app: src/**"],
        },
      ],
    });
    expect(p.status === 200, `propose refused (HTTP ${p.status}): ${p.text}`);
    const id = /^proposed (BS-\d+)/m.exec(p.text)?.[1];
    expect(id, `propose returned no id: ${p.text}`);
    out(`propose → ${p.text.trim()}`);

    // TE-0422: the stored node document carries the declared sections —
    // ## Options filled from the draft, ## Weighing as an empty head
    const nodeFile = readFileSync(join(ws, ".teamengage", "items", "BS", `${id}.md`), "utf8");
    expect(nodeFile.includes("## Options\n- fake alpha\n- fake beta\n"), `node file misses the filled ## Options: ${nodeFile}`);
    expect(nodeFile.includes("## Weighing\n"), `node file misses ## Weighing: ${nodeFile}`);
    out(`node file carries the pack's sections`);

    // ---- the CLI speaks the pack's words ----
    const ls1 = te(home, ["ls", "--ws", "bs_ws"]);
    expect(ls1.code === 0, `te ls exited ${ls1.code}: ${ls1.out}`);
    expect(ls1.out.includes(`${id} sparked`), `te ls misses 'sparked': ${ls1.out}`);
    out(`te ls → ${ls1.out.trim()}`);

    const ap = te(home, ["approve", id!, "--ws", "bs_ws"]);
    expect(ap.code === 0, `te approve exited ${ap.code}: ${ap.out}`);
    expect(ap.out.includes(`${id} → floated`), `approve output: ${ap.out}`);
    out(`te approve → ${ap.out.trim()}`);

    // ---- the work loop: floated → weighing → on_the_table ----
    const c = await coder.call("claim", id);
    expect(c.status === 200, `claim refused (HTTP ${c.status}): ${c.text}`);
    expect(c.text.split("\n")[0].startsWith(`weigh ${id} `), `claim reply misses the pack label: ${c.text}`);
    out(`claim → ${c.text.split("\n")[0]}`);

    const l = await coder.call("log", id, { note: "weighing the fake idea" });
    expect(l.status === 200, `log refused (HTTP ${l.status}): ${l.text}`);
    out(`log → ${l.text.trim()}`);

    const s = await coder.call("submit", id, {
      summary: "the spark was weighed — the third-pack e2e ran the loop",
      tests: "e2e asserts",
    });
    expect(s.status === 200, `submit refused (HTTP ${s.status}): ${s.text}`);
    expect(s.text.includes(`table ${id} → on_the_table`), `submit output misses the pack label: ${s.text}`);
    out(`submit → ${s.text.split("\n")[0]}`);

    // ---- a peer's verdict, then the human accepts → kept ----
    const h2 = await Agent.hello(daemon.url, {
      agent: "bs-rev",
      role: "reviewer",
      model: "bs-rev-model",
    });
    const rv = await h2.agent.call("review", id, {
      verdict: "ok",
      summary: "The third-pack e2e loop works — keep it.",
    });
    expect(rv.status === 200, `review refused (HTTP ${rv.status}): ${rv.text}`);
    expect(rv.text.startsWith(`judge ${id}: ok`), `review reply misses the pack label: ${rv.text}`);
    out(`review → ${rv.text.trim()}`);

    const ac = te(home, ["accept", id!, "--ws", "bs_ws"]);
    expect(ac.code === 0, `te accept exited ${ac.code}: ${ac.out}`);
    expect(ac.out.includes(`${id} → kept`), `accept output: ${ac.out}`);
    out(`te accept → ${ac.out.trim()}`);

    // ---- the surfaces carry the pack's types, statuses and labels ----
    const ls2 = te(home, ["ls", "--ws", "bs_ws"]);
    expect(ls2.out.includes(`${id} kept`), `te ls misses 'kept': ${ls2.out}`);
    out(`te ls → ${ls2.out.trim()}`);

    // `te glossary [word]` takes its first non-flag arg as the word — a
    // `--ws bs_ws` pair would feed 'bs_ws' as the word, so the one-workspace
    // default carries the call instead (gap filed: the word eats --ws's value)
    const gl = te(home, ["glossary"]);
    expect(gl.code === 0, `te glossary exited ${gl.code}: ${gl.out}`);
    for (const w of ["spark", "floated", "weighing", "on_the_table", "kept", "killed", "forum", "became"])
      expect(gl.out.includes(w), `te glossary misses '${w}': ${gl.out}`);
    out("te glossary → the pack's words print");

    const tok = JSON.parse(readFileSync(join(teDir, "daemon.json"), "utf8")).token as string;
    const pk = (await (
      await fetch(`${daemon.url}/api/pack?ws=bs_ws&token=${tok}`)
    ).json()) as {
      primary?: string;
      packs?: Record<
        string,
        {
          types?: { id: string }[];
          statuses?: { id: string; display?: { label?: string } }[];
          ui?: { actions?: Record<string, string> };
        }
      >;
    };
    expect(pk.primary === "brainstorm", `/api/pack primary: ${pk.primary}`);
    const bp = pk.packs?.brainstorm;
    expect(bp, "/api/pack misses packs.brainstorm");
    const types = (bp!.types ?? []).map((t) => t.id);
    for (const t of ["forum", "spark", "seed", "harvest"])
      expect(types.includes(t), `/api/pack types miss '${t}'`);
    const labels = Object.fromEntries(
      (bp!.statuses ?? []).map((s) => [s.id, s.display?.label]),
    );
    for (const [st, lb] of [
      ["sparked", "raw idea"],
      ["floated", "on the floor"],
      ["on_the_table", "on the table"],
      ["kept", "kept"],
      ["killed", "killed"],
    ]) expect(labels[st] === lb, `/api/pack status '${st}' label: ${labels[st]}`);
    expect(bp!.ui?.actions?.claim === "weigh", `/api/pack action label claim: ${bp!.ui?.actions?.claim}`);
    expect(bp!.ui?.actions?.accept === "keep", `/api/pack action label accept: ${bp!.ui?.actions?.accept}`);
    const guide = await (await fetch(`${daemon.url}/agent?role=coder`)).text();
    expect(guide.includes("weigh an item"), "GET /agent claim description misses the pack label");
    expect(guide.includes("table work"), "GET /agent submit description misses the pack label");
    out("/api/pack → primary brainstorm — types, statuses, labels and action labels asserted");

    out(`done — ${id} went sparked → floated → weighing → on_the_table → kept`);
    return 0;
  } finally {
    if (process.env.E2E_DEBUG) writeFileSync("/tmp/te-bs-daemon.log", daemon.output());
    await daemon.stop();
    out("daemon stopped");
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`brainstorm e2e: ${(e as Error).stack ?? e}\n`);
    process.exit(1);
  },
);

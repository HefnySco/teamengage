import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

/**
 * TE-0647 / F2 — a workspace whose only pack is `focus` runs on its own
 * daemon instance. The demo home's registry names only demo_focus, so the
 * module pack resolves to the workspace's own pack file — no Forge pack
 * sits under it. Before the fix the boot died on a duplicate
 * `POST /api/items/:id/` route: every pack-derived act name the Focus
 * pack does not declare (HOLD_STATUS, FEATURE_TYPE) degraded to "" and
 * registered the bare route twice. A Forge-only home still resolves
 * `teamengage` — the shared machine keeps its module pack.
 *
 * TEAMENGAGE_HOME points at a fixture home whose registry registers the
 * Focus demo copy alone — set before the first import so item.ts's PACK
 * load resolves it.
 */

const here = dirname(fileURLToPath(import.meta.url));
const demoFocus = join(here, "..", "demos", "focus");

const home = mkdtempSync(join(tmpdir(), "te-focus-only-"));
const wsRoot = join(home, "focus-ws");
cpSync(demoFocus, wsRoot, { recursive: true });
// TE-0648: a hot item behind an open depends_on — the Now? pick must skip it
writeFileSync(
  join(wsRoot, "captures", "ITM-0099.item.md"),
  `---
id: ITM-0099
type: item
version: 1
title: "Blocked hot item"
status: ready
domains: [focus]
priority: now
depends_on: [ITM-0005]
created: 2026-12-08T00:00:00.000Z
updated: 2026-12-08T00:00:00.000Z
---

Depends on ITM-0005 — not a Now? pick until it finishes.
`,
);
// TE-0695: an item waiting on Sara by her email key — the `for` relation
// resolves the address against the person's keys like the plain name
writeFileSync(
  join(wsRoot, "captures", "ITM-0100.item.md"),
  `---
id: ITM-0100
type: item
version: 1
title: "Waiting on Sara by email"
status: waiting
for: sara@focus.example
question:
  text: "waiting on Sara — the deck sign-off"
  asked_by: human
  asked_at: 2026-12-08T00:00:00.000Z
created: 2026-12-08T00:00:00.000Z
updated: 2026-12-08T00:00:00.000Z
---

for is an email address — it resolves to PER-0001 through her keys.
`,
);
// TE-0695: an unknown `for` name — it loads as a plain string and keeps
// its old Now? meaning (not the human's move), no resolved person
writeFileSync(
  join(wsRoot, "captures", "ITM-0101.item.md"),
  `---
id: ITM-0101
type: item
version: 1
title: "Waiting on a name nobody knows"
status: waiting
for: Nobody
question:
  text: "waiting on Nobody"
  asked_by: human
  asked_at: 2026-12-08T00:00:00.000Z
created: 2026-12-08T00:00:00.000Z
updated: 2026-12-08T00:00:00.000Z
---

for names no person — the string stays as stored.
`,
);
execFileSync("git", ["init", "-b", "main"], { cwd: wsRoot });
execFileSync("git", ["config", "user.email", "t@t"], { cwd: wsRoot });
execFileSync("git", ["config", "user.name", "t"], { cwd: wsRoot });
execFileSync("git", ["add", "-A"], { cwd: wsRoot });
execFileSync("git", ["commit", "-m", "init"], { cwd: wsRoot });
mkdirSync(join(home, ".teamengage"), { recursive: true });
writeFileSync(
  join(home, ".teamengage", "workspaces.yaml"),
  YAML.stringify({ workspaces: { demo_focus: { root: wsRoot } } }),
);
const ENV_HOME = process.env.TEAMENGAGE_HOME;
process.env.TEAMENGAGE_HOME = home;

/** A fixture home registering one workspace — the module-pack probes below. */
function homeWith(name: string, packsLine: string): string {
  const h = mkdtempSync(join(tmpdir(), "te-focus-only-home-"));
  const root = join(h, name);
  mkdirSync(join(root, ".teamengage"), { recursive: true });
  writeFileSync(
    join(root, ".teamengage", "workspace.yaml"),
    `name: ${name}\nprefix: ${name.slice(0, 2).toUpperCase()}\n${packsLine}`,
  );
  mkdirSync(join(h, ".teamengage"), { recursive: true });
  writeFileSync(
    join(h, ".teamengage", "workspaces.yaml"),
    YAML.stringify({ workspaces: { [name]: { root } } }),
  );
  return h;
}

const homes: string[] = [home];
let daemon: { url: string; close: () => Promise<void> };
let api: (path: string, init?: RequestInit) => Promise<Response>;

beforeAll(async () => {
  const { resolveWorkspace } = await import("../src/core/config/config.js");
  const { PlansStore } = await import("../src/daemon/store/store.js");
  const { SessionRegistry } = await import("../src/daemon/sessions/sessions.js");
  const { EventBus, registerEventRoutes } = await import("../src/daemon/api/events.js");
  const { registerApiRoutes } = await import("../src/daemon/api/api.js");
  const { registerUiRoutes } = await import("../src/daemon/api/ui.js");
  const { registerAgentRoutes } = await import("../src/agent/http.js");
  const { startDaemon } = await import("../src/daemon/server/server.js");

  const ws = resolveWorkspace(wsRoot, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx = {
    home,
    machine: "test",
    workspaces: new Map([["demo_focus", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);
  daemon = await startDaemon({
    home,
    health: () => ({ machine: "test", env: "demo", workspaces: [...ctx.workspaces.keys()] }),
    register: (app) => {
      registerApiRoutes(app, ctx as never);
      registerEventRoutes(app, ctx.bus);
      registerUiRoutes(app, ctx as never);
      registerAgentRoutes(app, ctx as never);
    },
  });
  const token = (daemon as { token: string }).token;
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
  if (ENV_HOME === undefined) delete process.env.TEAMENGAGE_HOME;
  else process.env.TEAMENGAGE_HOME = ENV_HOME;
});

describe("the Focus workspace stands alone — packs: [focus] (TE-0647)", () => {
  it("the registry resolves the workspace's own pack as the module pack", async () => {
    const { modulePackName, resolveModulePackPath, loadWorkspacePacks } = await import(
      "../src/core/pack/load.js"
    );
    expect(modulePackName(home)).toBe("focus");
    expect(resolveModulePackPath(home)).toBe(join(wsRoot, "packs", "focus", "pack.yaml"));
    const reg = loadWorkspacePacks(wsRoot);
    expect(reg.primary).toBe("focus");
    expect([...reg.packs.keys()].sort()).toEqual(["focus"]);
  });

  it("the pack and the demo files carry no Forge shim types", async () => {
    const { loadPack } = await import("../src/core/pack/load.js");
    const pack = loadPack(join(wsRoot, "packs", "focus", "pack.yaml"));
    const typeIds = pack.types.map((t) => t.id);
    // TE-0648: the routine type is gone — a repeating item carries `repeat`;
    // TE-0695: the person card is the third document type;
    // TE-0697: the conversation node is the fourth
    expect(typeIds).toEqual(["item", "note", "person", "conversation"]);
    for (const dir of ["captures", "notes", "conversations"]) {
      for (const f of readdirSync(join(wsRoot, dir))) {
        // TE-0697: a conversation's transcript sidecar carries no frontmatter
        if (f.endsWith(".transcript.md")) continue;
        const fm = /^---\n([\s\S]*?)\n---/.exec(readFileSync(join(wsRoot, dir, f), "utf8"))?.[1] ?? "";
        const type = /^type: (\S+)/m.exec(fm)?.[1];
        expect(type, `${dir}/${f}`).not.toMatch(/^(task|schedule|idea)$/);
      }
    }
  });

  it("the daemon boots and serves the workspace — item and note index", async () => {
    const health = (await (await api("/health")).json()) as { workspaces: string[] };
    expect(health.workspaces).toEqual(["demo_focus"]);
    const items = (await (await api("/api/items?ws=demo_focus")).json()) as Array<{
      id: string;
      type: string;
    }>;
    const byType = new Map(items.map((i) => [i.id, i.type]));
    expect(byType.get("ITM-0001")).toBe("item");
    expect(byType.get("NOT-0001")).toBe("note");
    // TE-0648: the routine file is a repeating item now
    expect(byType.get("ITM-0008")).toBe("item");
    // TE-0695: the two seeded person cards index as person nodes
    expect(byType.get("PER-0001")).toBe("person");
    expect(byType.get("PER-0002")).toBe("person");
  });

  it("the person card resolves `for`/`about_person` strings and lists the owe facets (TE-0695)", async () => {
    type Brief = {
      item: { meta: Record<string, unknown>; resolved?: Record<string, { key: string; nodes: string[] }[]> };
      linked_from?: Record<string, { id: string; label?: string; refs: { id: string }[] }>;
    };
    // `for: Sara` resolves to her card — an email key resolves the same
    const itm5 = (await (await api("/api/items/ITM-0005?ws=demo_focus")).json()) as Brief;
    expect(itm5.item.meta.for).toBe("Sara");
    expect(itm5.item.resolved?.for?.[0]?.nodes).toEqual(["PER-0001"]);
    const itm100 = (await (await api("/api/items/ITM-0100?ws=demo_focus")).json()) as Brief;
    expect(itm100.item.meta.for).toBe("sara@focus.example");
    expect(itm100.item.resolved?.for?.[0]?.nodes).toEqual(["PER-0001"]);
    // an unknown name stays a plain string — it resolves to no node and
    // still loads; the Now? pick is unchanged below
    const itm101 = (await (await api("/api/items/ITM-0101?ws=demo_focus")).json()) as Brief;
    expect(itm101.item.meta.for).toBe("Nobody");
    expect(itm101.item.resolved?.for?.[0]?.nodes).toEqual([]);
    // the person page's owe lists: "They owe me" names the items waiting
    // on Sara, "I owe them" the items of mine about her
    const sara = (await (await api("/api/items/PER-0001?ws=demo_focus")).json()) as Brief;
    expect(sara.linked_from?.they_owe_me?.label).toBe("They owe me");
    expect(sara.linked_from?.they_owe_me?.refs.map((r) => r.id)).toEqual(
      expect.arrayContaining(["ITM-0005", "ITM-0100"]),
    );
    expect(sara.linked_from?.i_owe_them?.label).toBe("I owe them");
    expect(sara.linked_from?.i_owe_them?.refs.map((r) => r.id)).toEqual(["ITM-0009"]);
    // Omar has no referrers — the facets stay empty, the card still loads
    const omar = (await (await api("/api/items/PER-0002?ws=demo_focus")).json()) as Brief;
    expect(omar.linked_from?.they_owe_me).toBeUndefined();
  });

  it("the Focus flow works — Now? picks, the human moves an item, a pack-degraded route is absent", async () => {
    const now = (await (await api("/api/now?ws=demo_focus")).json()) as {
      id: string;
      meta: Record<string, unknown>;
    };
    // ITM-0099's "now" priority would lead — its open depends_on keeps it out
    expect(now.id).toBe("ITM-0002");
    expect(now.meta.due).toBe("2026-12-05T12:00:00.000Z");
    const res = await api("/api/items/ITM-0001/approve?ws=demo_focus", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    // the pack has no hold status — the degraded route name registers nothing
    // (pre-fix it registered '/api/items/:id/' twice and the boot died)
    const hold = await api("/api/items/ITM-0001/hold?ws=demo_focus", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(hold.status).toBe(404);
  });

  it("a Forge home keeps the shipped module pack — same machine, other instance unchanged", async () => {
    const { modulePackName, loadPack, phaseStatus } = await import("../src/core/pack/load.js");
    const forge = homeWith("forge_ws", "packs: [teamengage]\n");
    homes.push(forge);
    expect(modulePackName(forge)).toBe("teamengage");
    // the shipped pack still resolves the strict Forge vocabulary
    const pack = loadPack(join(here, "..", "src", "packs", "teamengage", "pack.yaml"));
    expect(phaseStatus(pack, "in_review")).toBe("in_review");
    expect(pack.statuses.some((s) => s.flag === "pauses")).toBe(true);
    expect(pack.types.some((t) => t.id === "feature")).toBe(true);
  });
});

import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { SYSTEM_CLOCK } from "../src/core/clock/clock.js";
import { compareIds } from "../src/core/address/refs.js";
import { isSourceType } from "../src/daemon/pack.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * LC4 (TE-0569): time the whole /api/inbox/counts body after a 1-item
 * write on the real de_tasks workspace. Read-only — the "write" is an
 * in-memory ChangeLog commit, no file edits.
 * Usage: npx vite-node scripts/prof-lc4-counts.ts [workspace-root]
 */
const root = process.argv[2] ?? "/home/mhefny/de_code/Tasks";
const home = process.env.HOME!;

const ws = resolveWorkspace(root, { home });
const store = new PlansStore(ws, "bench", SYSTEM_CLOCK);
await store.init();
console.log("store.init done,", store.idx.items.size, "items");

const wsr: WorkspaceRuntime = { ws, store };
const sessions = new SessionRegistry("bench", undefined, SYSTEM_CLOCK);
const ops = new WorkspaceOps(wsr, sessions, undefined, home, SYSTEM_CLOCK);

// warm every cache once
await ops.findings();
await ops.pendingLessons();
await ops.trustSuggestions();
await ops.trustRuleChecks();
await ops.lessonPromotions();
ops.orphanDecisions();

async function inboxCounts(): Promise<number> {
  const t = performance.now();
  // mirror of the /api/inbox/counts route body (api.ts)
  const items = [...ops.index.items.values()]
    .filter((i) => !i.meta.archived)
    .sort((a, b) => compareIds(a.meta.id, b.meta.id));
  const drafts = items.filter(
    (i) => i.meta.status === "draft" && !isSourceType(i.meta.type),
  );
  void drafts;
  await ops.findings();
  await ops.pendingLessons();
  await ops.trustSuggestions();
  await ops.trustRuleChecks();
  await ops.lessonPromotions();
  ops.orphanDecisions();
  return performance.now() - t;
}

console.log("inbox/counts noop      ", (await inboxCounts()).toFixed(1), "ms");

const victim = [...store.idx.items.keys()][0];
store.changes.commit({ changed: [victim], removed: [] });
console.log("inbox/counts 1-item wr ", (await inboxCounts()).toFixed(1), "ms");
store.changes.commit({ changed: [victim], removed: [] });
console.log("inbox/counts 2nd wr    ", (await inboxCounts()).toFixed(1), "ms");
store.changes.commit({ changed: [victim], removed: [] });
console.log("inbox/counts 3rd wr    ", (await inboxCounts()).toFixed(1), "ms");

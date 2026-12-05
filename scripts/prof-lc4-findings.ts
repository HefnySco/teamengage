import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { SYSTEM_CLOCK } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * LC4 (TE-0569) bench: findings() on the real de_tasks workspace.
 * Read-only — the "write" is an in-memory ChangeLog commit, no file edits.
 * Usage: npx vite-node scripts/prof-lc4-findings.ts [workspace-root]
 */
const root = process.argv[2] ?? "/home/mhefny/de_code/Tasks";
const home = process.env.HOME!;

const t0 = performance.now();
const ws = resolveWorkspace(root, { home });
const store = new PlansStore(ws, "bench", SYSTEM_CLOCK);
await store.init();
console.log(
  "store.init",
  (performance.now() - t0).toFixed(0),
  "ms,",
  store.idx.items.size,
  "items",
);

const wsr: WorkspaceRuntime = { ws, store };
const sessions = new SessionRegistry("bench", undefined, SYSTEM_CLOCK);
const ops = new WorkspaceOps(wsr, sessions, undefined, home, SYSTEM_CLOCK);

// 1. cold findings() — the full assemble
let t = performance.now();
const first = await ops.findings();
console.log("findings() cold", (performance.now() - t).toFixed(1), "ms,", first.length, "findings");

// 2. repeat with nothing changed — the fast path
t = performance.now();
await ops.findings();
console.log("findings() noop ", (performance.now() - t).toFixed(1), "ms");

// 3. simulate a write: commit a one-item delta into the ChangeLog —
//    no file is touched; findings() must recompute only that item
const victim = [...store.idx.items.keys()][0];
t = performance.now();
store.changes.commit({ changed: [victim], removed: [] });
const inc = await ops.findings();
console.log(
  `findings() after 1-item write (${victim})`,
  (performance.now() - t).toFixed(1),
  "ms,",
  inc.length,
  "findings",
);

// 4. a second write — neighbour-free delta again
t = performance.now();
store.changes.commit({ changed: [victim], removed: [] });
await ops.findings();
console.log("findings() after 2nd write", (performance.now() - t).toFixed(1), "ms");

// 5. sanity: incremental vs forced-full equality on the real workspace
const st = (
  ops as unknown as { findingsState(): { seeded: boolean; version: number } }
).findingsState();
const incNow = await ops.findings();
st.seeded = false;
st.version = -1;
const full = await ops.findings();
const same = JSON.stringify(incNow) === JSON.stringify(full);
console.log("incremental == full on de_tasks:", same, `(${incNow.length} vs ${full.length})`);
if (!same) {
  const a = new Map(incNow.map((f) => [JSON.stringify(f), f]));
  const b = new Map(full.map((f) => [JSON.stringify(f), f]));
  for (const [k] of a) if (!b.has(k)) console.log("only-incremental:", k.slice(0, 200));
  for (const [k] of b) if (!a.has(k)) console.log("only-full:", k.slice(0, 200));
}

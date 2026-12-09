#!/usr/bin/env node
import { existsSync, writeFileSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { basename, join } from "node:path";
import {
  teHome,
  loadMachineConfig,
  MACHINE_RUN_TEMPLATE,
  loadRegistry,
  projectEntries,
  resolveWorkspace,
  superglobalEntries,
  machinePrefixCollisions,
  prefixUseLabel,
  workspacePrefixUses,
} from "../core/config/config.js";
import { PlansStore } from "./store/store.js";
import { SYSTEM_CLOCK } from "../core/clock/clock.js";
import { PlansWatcher } from "./watch/watch.js";
import { OverlayTracker } from "./overlay/tracker.js";
import { startDaemon, runningDaemon } from "./server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "./server/context.js";
import { Dispatcher } from "./dispatch/dispatch.js";
import { SessionRegistry } from "./sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./api/events.js";
import { registerApiRoutes } from "./api/api.js";
import { LinkedWorkspaces } from "./links/links.js";
import { registerUiRoutes } from "./api/ui.js";
import { registerMcpRoutes } from "../mcp/server/mcp.js";
import { registerAgentRoutes } from "../agent/http.js";
import { registerReadTools } from "../mcp/tools/read.js";
import { registerWriteTools } from "../mcp/tools/write.js";
import { parseDuration } from "../core/model/workspace.js";
import { reconcile, pushPlansAuto } from "./sync/sync.js";
import { WorkspaceOps } from "./api/ops.js";
import { fireNotify, notifyKind } from "./effects/notify.js";
import { loadPack, type Pack } from "../core/pack/index.js";


/** Default agent-facing port — a stable URL for `GET /agent`. */
const DEFAULT_PORT = 4747;

/**
 * Which deployment this daemon serves. `TE_ENV` wins; a home named
 * `*.teamengage-test` (the `scripts/service.sh install --env test` layout)
 * counts as test too, so a daemon spawned outside the unit still marks
 * itself. The web UI shows a TEST banner on "test" (via /health).
 */
function daemonEnv(home?: string): string {
  if (process.env.TE_ENV) return process.env.TE_ENV;
  return basename(home ?? homedir()).endsWith("-test") ? "test" : "live";
}

/** pid liveness probe — signal 0 checks without delivering. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Serialize daemon startup. Two teamengaged in the same load window both pass
 * runningDaemon() — neither has written daemon.json yet — and then both bind.
 * An O_EXCL lock file closes the window: the first writer proceeds, the other
 * reports the already-running daemon. A lock whose pid is dead is stale (the
 * holder died mid-start) and is taken over.
 * Returns "acquired", the live holder's pid, or -1 when the lock kept
 * churning (treated as held).
 */
function acquireDaemonLock(lockPath: string): number | "acquired" {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      return "acquired";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const holder = Number(readFileSync(lockPath, "utf8"));
    if (holder && pidAlive(holder)) return holder;
    try {
      unlinkSync(lockPath); // stale — take over; losers of this race see the new file
    } catch {
      /* already replaced */
    }
  }
  return -1;
}

/** sync:auto trailing-edge push timers, one per workspace (DE-0299). */
const autoPushTimers = new Map<string, NodeJS.Timeout>();

/**
 * DE-0299 sync:auto — schedule a plans-repo push a moment after a daemon
 * commit lands. Debounced so a burst of mutations pushes once; failures
 * reach the human as an `auto_push` inbox line, never a thrown error.
 */
function autoPushSoon(ctx: DaemonCtx, workspace: string): void {
  // TE-0669: the superglobal workspace lives outside ctx.workspaces but its
  // plans repo still honors sync: auto.
  const wsr =
    ctx.workspaces.get(workspace) ??
    (ctx.superGlobalName === workspace ? ctx.superGlobal : undefined);
  if (!wsr || wsr.ws.config.sync !== "auto") return;
  clearTimeout(autoPushTimers.get(workspace));
  autoPushTimers.set(
    workspace,
    setTimeout(() => {
      autoPushTimers.delete(workspace);
      pushPlansAuto(wsr)
        .then((p) => {
          if (!p.pushed && p.reason) {
            ctx.bus.notify("auto_push", { workspace, message: `sync:auto — ${p.reason}` });
          }
        })
        .catch((err: Error) =>
          ctx.bus.notify("auto_push", { workspace, message: `sync:auto push failed: ${err.message}` }),
        );
    }, 2_000),
  );
}

/**
 * teamengaged — one instance per machine (DESIGN §6.1).
 * Loads every registered workspace, serializes all plan writes through each
 * workspace's store, and serves the agent/human interfaces on 127.0.0.1.
 */
async function main(): Promise<number | undefined> {
  const home = process.env.TEAMENGAGE_HOME;
  const teDir = teHome(home);
  // the port this daemon tries to bind — dispatchers seed prompts with it
  // until the bound port arrives via setBaseUrl
  const preferredPort = Number(process.env.TE_PORT) || DEFAULT_PORT;
  const env = daemonEnv(home);
  mkdirSync(teDir, { recursive: true });

  // machine.yaml: created on first run from the hostname
  const machinePath = join(teDir, "machine.yaml");
  if (!existsSync(machinePath)) {
    writeFileSync(machinePath, `name: ${hostname()}\n${MACHINE_RUN_TEMPLATE}`);
  }
  const machine = loadMachineConfig(home).name;

  // one daemon per machine: a healthy one answers /health — report and exit.
  // Checked before the workspace load so a second start stays cheap.
  let running = await runningDaemon(home);
  if (running) {
    process.stdout.write(`teamengaged already running at http://127.0.0.1:${running.port}\n`);
    return 0;
  }

  // same-window starts both pass that check — the lock decides which proceeds
  const lockPath = join(teDir, "daemon.lock");
  const holder = acquireDaemonLock(lockPath);
  if (holder !== "acquired") {
    running = await runningDaemon(home);
    process.stdout.write(
      running
        ? `teamengaged already running at http://127.0.0.1:${running.port}\n`
        : holder > 0
          ? `teamengaged already running (pid ${holder}, starting up)\n`
          : `teamengaged already running\n`,
    );
    return 0;
  }
  process.on("exit", () => {
    try {
      if (Number(readFileSync(lockPath, "utf8")) === process.pid) unlinkSync(lockPath);
    } catch {
      /* replaced or gone */
    }
  });

  const registry = loadRegistry(home);

  // already serving? report and exit before any store/watcher/overlay is
  // started — those hold event-loop handles, so exiting after they start
  // leaves a hung process
  const already = await runningDaemon(home);
  if (already) {
    process.stdout.write(`teamengaged already running at http://127.0.0.1:${already.port}\n`);
    return 0;
  }

  // TE-0268 (B1): load and validate the kernel's pack at start — the rules
  // described on the SE-0073 model. No module reads them from it yet, but
  // a missing or invalid pack is fatal.
  let pack: Pack;
  try {
    pack = loadPack();
  } catch (e) {
    process.stderr.write(`teamengaged: ${(e as Error).message}\n`);
    return 1;
  }
  process.stdout.write(
    `teamengaged: pack ${pack.name} v${pack.version} loaded ` +
      `(${pack.statusIds.length} statuses, ${pack.transitions.length} transitions)\n`,
  );

  const ctx: DaemonCtx = {
    home: home ?? homedir(),
    machine,
    workspaces: new Map(),
    loadErrors: new Map(),
    sessions: new SessionRegistry(machine, undefined, SYSTEM_CLOCK),
    bus: new EventBus(),
    dispatchers: new Map(),
  };
  // GL-0329: the team panel tracks sessions live over SSE
  ctx.sessions.onChange = (kind, s) =>
    ctx.bus.notify(kind === "start" ? "session_start" : "session_end", {
      id: s.id,
      agent: s.agent,
      role: s.role,
      tier: s.tier,
    });
  let seenIdle = false;
  // TE-0669 / G1: project workspaces load into ctx.workspaces; the one
  // superglobal entry loads into its own slot — never the project map.
  const superEntries = superglobalEntries(registry);
  const loadEntries = [...projectEntries(registry)];
  if (superEntries.length === 1) {
    loadEntries.push(superEntries[0]);
  } else if (superEntries.length > 1) {
    const names = superEntries.map(([n]) => n).sort().join(", ");
    for (const [n] of superEntries) {
      ctx.loadErrors!.set(n, `two superglobal workspaces registered (${names}) — keep one`);
    }
  }
  for (const [name, entry] of loadEntries) {
    try {
      const ws = resolveWorkspace(entry.root, { home });
      const store = new PlansStore(ws, machine, SYSTEM_CLOCK);
      await store.init();
      // TE-0324 / K-d: the workspace's pack registry is loaded and validated
      // inside Index.load — surface what the workspace actually runs on
      process.stdout.write(`teamengaged: workspace '${name}' packs: ${store.idx.packNames.join(", ")}\n`);
      store.onEvent = (ev, meta, delta) => {
        // LC1: every event carries the workspace version and the item ids
        // the write changed — the web store delta-fetches on these
        ctx.bus.publish(ev, {
          ws: name,
          version: delta?.version ?? store.changes.current,
          ids: delta?.ids ?? (ev.item ? [ev.item] : []),
        });
        // GL-0327: decision events alert the human through notify: rules
        const kind = notifyKind(ev, meta, ws.config.max_attempts);
        if (kind)
          fireNotify(ws, kind, { event: ev }).catch((err: Error) =>
            ctx.bus.notify("notify", { workspace: name, message: `notify failed: ${err.message}` }),
          );
      };
      const links = await LinkedWorkspaces.load(ws, home);
      const watcher = new PlansWatcher(store, {
        staleAfterMs: parseDuration(ws.config.stale_after),
        onEvent: (e) => {
          ctx.bus.notify("watch", { workspace: name, kind: e.kind, path: e.path, item: e.item, message: e.message });
          if (e.kind === "claim_change") {
            const wsr = ctx.workspaces.get(name);
            if (wsr) {
              reconcile(wsr, (msg) =>
                ctx.bus.notify("reconcile", { workspace: name, message: msg }),
              ).catch((err: Error) =>
                // an unhandled rejection here would kill the daemon
                ctx.bus.notify("reconcile", {
                  workspace: name,
                  message: `reconcile failed: ${err.message}`,
                }),
              );
            }
          }
        },
      });
      await watcher.start();
      let overlay: OverlayTracker | undefined;
      if (ws.config.mode === "overlay") {
        overlay = new OverlayTracker(store, {
          onEvent: (e) => ctx.bus.notify("watch", { workspace: name, kind: e.kind, item: e.items?.join(","), message: e.message }),
        });
        await overlay.start();
      }
      const wsr: WorkspaceRuntime = { ws, store, watcher, overlay, links };
      const isSuper = entry.superglobal === true;
      if (isSuper) {
        ctx.superGlobal = wsr;
        ctx.superGlobalName = name;
      } else {
        ctx.workspaces.set(name, wsr);
      }
      // DE-0299 sync:auto — every daemon commit to the plans repo is pushed
      // promptly (debounced): claims, new items, ops locks and every other
      // mutation reach the other machines without waiting for `te sync`.
      store.onCommit = () => autoPushSoon(ctx, name);
      if (isSuper) continue;
      // TE-0165: the registry is shared; the shortest workspace limit wins
      const idle = parseDuration(ws.config.session_idle_after);
      ctx.sessions.idleAfterMs = seenIdle ? Math.min(ctx.sessions.idleAfterMs, idle) : idle;
      seenIdle = true;
      ctx.dispatchers!.set(
        name,
        new Dispatcher(
          wsr,
          ctx.sessions,
          ctx.home,
          (kind, data) =>
            ctx.bus.notify(kind, {
              workspace: name,
              message:
                kind === "dispatch_off"
                  ? String(data.reason)
                  : `${kind}: ${data.id ? `${data.id} ` : ""}${data.role ?? ""} ${data.command ?? data.error ?? ""}`.trim(),
            }),
          preferredPort,
        ),
      );
    } catch (e) {
      const msg = (e as Error).message;
      process.stderr.write(`teamengaged: skipping workspace '${name}': ${msg}\n`);
      ctx.loadErrors!.set(name, msg);
    }
  }

  const prefixUses = [...ctx.workspaces.entries()].flatMap(([workspace, wsr]) =>
    workspacePrefixUses(workspace, wsr.ws.config, wsr.ws.root),
  );
  // TE-0669: the superglobal prefix (SGL) joins the same machine-wide clash check.
  if (ctx.superGlobal && ctx.superGlobalName) {
    prefixUses.push(
      ...workspacePrefixUses(ctx.superGlobalName, ctx.superGlobal.ws.config, ctx.superGlobal.ws.root),
    );
  }
  ctx.machineFindings = machinePrefixCollisions(prefixUses).map((collision) => ({
    severity: "error",
    kind: "duplicate_id",
    message:
      `ID prefix '${collision.prefix}' is used by ${collision.uses.map(prefixUseLabel).join(" and ")} — ` +
      "a prefix must name one workspace or project on this machine",
  }));

  // recheck after the load: a daemon that never took the lock (embedded
  // startDaemon) may have come up meanwhile
  running = await runningDaemon(home);
  if (running) {
    // a daemon started while the workspaces loaded — close what we opened
    // (watchers/overlays hold event-loop handles), then report and exit
    for (const w of [...ctx.workspaces.values(), ...(ctx.superGlobal ? [ctx.superGlobal] : [])]) {
      await w.watcher?.close();
      await w.overlay?.close();
      await w.store.enqueue(async () => {}); // drain queued writes
    }
    process.stdout.write(`teamengaged already running at http://127.0.0.1:${running.port}\n`);
    return 0;
  }

  const handle = await startDaemon({
    home,
    // stable agent URL http://127.0.0.1:4747/agent (TE_PORT overrides)
    port: preferredPort,
    health: () => ({
      machine,
      env,
      // TE-0410: the restart button's baseline — a different pid proves
      // the answering daemon is the restarted one, not the old process
      pid: process.pid,
      workspaces: [...ctx.workspaces.keys()],
      ...(ctx.superGlobalName ? { superglobal: ctx.superGlobalName } : {}),
      ...(ctx.loadErrors?.size
        ? { load_errors: Object.fromEntries(ctx.loadErrors) }
        : {}),
    }),
    register: async (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
      registerUiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
    },
    onShutdown: async () => {
      for (const d of ctx.dispatchers?.values() ?? []) {
        d.stopAll();
      }
      for (const w of [...ctx.workspaces.values(), ...(ctx.superGlobal ? [ctx.superGlobal] : [])]) {
        await w.watcher?.close();
        await w.overlay?.close();
        await w.store.enqueue(async () => {}); // drain queued writes
      }
    },
  });
  for (const d of ctx.dispatchers?.values() ?? []) {
    d.setBaseUrl(`http://127.0.0.1:${handle.port}`);
  }
  const dispatchTimer = setInterval(() => {
    for (const [name] of ctx.workspaces) {
      try {
        ctx.dispatchers?.get(name)?.tick();
      } catch (err) {
        ctx.bus.notify("dispatch", {
          workspace: name,
          message: `dispatch tick failed: ${(err as Error).message}`,
        });
      }
    }
  }, 10_000);
  dispatchTimer.unref();
  // autonomy: solo — accept submissions whose ok review has aged past
  // auto_accept_after; auto_archive_after — archive items finished past the
  // duration (strict workspaces / unset keys return nothing); a plan whose
  // parts and problems are all finished is marked done on the same sweep
  const digestSent = new Map<string, string>(); // workspace → last UTC day a digest alert went out
  const autoTimer = setInterval(() => {
    for (const [name, wsr] of ctx.workspaces) {
      const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
      ops.autoAccept()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_accept", { workspace: name, message: `auto-accepted ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_accept", { workspace: name, message: `auto-accept failed: ${err.message}` }));
      // TE-0456: pack-declared automatic transitions — one due row per item per tick
      ops.autoTransitions()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_transition", { workspace: name, message: `auto-transitions fired on ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_transition", { workspace: name, message: `auto-transition sweep failed: ${err.message}` }));
      // TE-0460: schedule nodes — one fresh item per cadence, exactly once
      ops.autoSpawns()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_spawn", { workspace: name, message: `schedules spawned ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_spawn", { workspace: name, message: `spawn sweep failed: ${err.message}` }));
      // TE-0648: repeating nodes — a terminal item with a cadence spawns
      // its successor, exactly once
      ops.autoRepeats()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_repeat", { workspace: name, message: `repeats spawned ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_repeat", { workspace: name, message: `repeat sweep failed: ${err.message}` }));
      // TE-0369: auto_approve_rules — drafts with a current low-risk approve
      // advice past the rule's delay are approved on the same sweep
      ops.autoApprove()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_approve", { workspace: name, message: `auto-approved ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_approve", { workspace: name, message: `auto-approve failed: ${err.message}` }));
      ops.autoCompletePlans()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_plan_done", { workspace: name, message: `auto-completed plans: ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_plan_done", { workspace: name, message: `auto-plan-done sweep failed: ${err.message}` }));
      ops.autoCompleteSources()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_source_done", { workspace: name, message: `auto-completed sources: ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_source_done", { workspace: name, message: `auto-source-done sweep failed: ${err.message}` }));
      ops.autoArchive()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("auto_archive", { workspace: name, message: `auto-archived ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("auto_archive", { workspace: name, message: `auto-archive failed: ${err.message}` }));
      // TE-0207 + TE-0423: sweep claims nobody handles — dispatcher-held
      // items are passed so a running child's claim is never released under
      // it; the minted-session predicate lets the sweep release a dead
      // dispatch session's claim early, and each released item's next pick
      // waits dispatch_retry_after so a flaky link cannot churn
      const dispatcher = ctx.dispatchers?.get(name);
      ops.autoRelease(
        SYSTEM_CLOCK.now(),
        dispatcher?.heldItemIds(),
        (holder) => ctx.sessions.isDispatchMinted(holder) || (dispatcher?.isMintedSession(holder) ?? false),
      )
        .then((swept) => {
          for (const s of swept) {
            ctx.bus.notify("claim_swept", {
              workspace: name,
              id: s.id,
              message: `swept ${s.id} — ${s.why} holder ${s.holder}${s.cause ? ` (${s.cause})` : ""}, last touch ${s.ageMin}m ago`,
            });
          }
          // only a dead-session release sets the retry backoff — an
          // auto_release_after sweep keeps its old re-pick timing
          dispatcher?.noteSwept(swept.filter((s) => s.cause).map((s) => s.id));
        })
        .catch((err: Error) => ctx.bus.notify("auto_release", { workspace: name, message: `auto-release failed: ${err.message}` }));
      // TE-0192: claim files on finished items are orphaned locks — drop them
      ops.dropOrphanedClaims()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("claim_orphans", { workspace: name, message: `removed claims on finished items: ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("claim_orphans", { workspace: name, message: `orphan-claim sweep failed: ${err.message}` }));
      // GL-0324: a peer question unanswered past peer_answer_after becomes the human's → waiting
      ops.peerAnswerSweep()
        .then((ids) => {
          if (ids.length) ctx.bus.notify("peer_timeout", { workspace: name, message: `peer questions timed out: ${ids.join(", ")}` });
        })
        .catch((err: Error) => ctx.bus.notify("peer_timeout", { workspace: name, message: `peer-timeout sweep failed: ${err.message}` }));
      // GL-0327: a `digest` rule posts the day's digest once per UTC day
      const day = SYSTEM_CLOCK.iso().slice(0, 10);
      if (wsr.ws.config.notify.some((r) => r.on === "digest") && digestSent.get(name) !== day) {
        digestSent.set(name, day);
        ops.digest()
          .then((d) => fireNotify(wsr.ws, "digest", { digest: d }))
          .catch((err: Error) => ctx.bus.notify("notify", { workspace: name, message: `digest notify failed: ${err.message}` }));
      }
    }
  }, 60_000);
  autoTimer.unref();
  process.stdout.write(
    `teamengaged ${machine} listening at ${handle.url} (${ctx.workspaces.size} workspace(s)${ctx.superGlobal ? " + superglobal" : ""})\n` +
      `agents: ${handle.url}/agent\n` +
      (handle.portFallback ? `note: port ${preferredPort} was busy — using a random port\n` : ""),
  );
  return undefined; // keep process alive via server
}

main().then(
  (code) => {
    if (typeof code === "number") process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`teamengaged: ${(e as Error).message}\n`);
    process.exitCode = 1;
  },
);

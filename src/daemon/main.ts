#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { writeHeapSnapshot } from "node:v8";
import {
  existsSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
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
import { startDaemon, runningDaemon, portHolderPid } from "./server/server.js";
import type { DaemonInfo } from "./server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "./server/context.js";
import type { LoadedWorkspace } from "../core/config/config.js";
import { Dispatcher } from "./dispatch/dispatch.js";
import { SessionRegistry } from "./sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./api/events.js";
import { registerApiRoutes } from "./api/api.js";
import { LinkedWorkspaces, type KnownWorkspaceIndex } from "./links/links.js";
import { registerUiRoutes } from "./api/ui.js";
import { registerMcpRoutes } from "../mcp/server/mcp.js";
import { registerAgentRoutes } from "../agent/http.js";
import { registerReadTools } from "../mcp/tools/read.js";
import { registerWriteTools } from "../mcp/tools/write.js";
import { parseDuration } from "../core/model/workspace.js";
import { reconcile, pushPlansAuto } from "./sync/sync.js";
import { WorkspaceOps } from "./api/ops.js";
import { runWorkspaceWorktreeCleanup } from "./effects/worktree-clean.js";
import { fireNotify, notifyKind } from "./effects/notify.js";
import { loadPack, type Pack } from "../core/pack/index.js";
import {
  syncAllGeneratedOpeners,
  syncGeneratedOpener,
  type OpenerWorkspaceTarget,
} from "../core/skills/generated.js";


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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** the systemd user unit this deployment's daemon runs as — the same env
 * rule dispatch.ts's dispatchUnitName and api.ts's restartUnitName use */
function serviceUnitName(home?: string): string {
  return daemonEnv(home) === "test" ? "teamengaged-test" : "teamengaged";
}

/**
 * TE-0708: is this process the systemd unit's main pid? Same probe the
 * dispatch protection warning uses — systemd stamps INVOCATION_ID on
 * whatever it launches (and agent children inherit it), so the unit's
 * MainPID must match too. A hand-run `te daemon` — a terminal on a modern
 * distro also carries INVOCATION_ID — or an agent-spawned start answers
 * false.
 */
function isServiceMainProcess(home?: string): boolean {
  if (!process.env.INVOCATION_ID) return false;
  const probe = spawnSync(
    "systemctl",
    ["--user", "show", "-p", "MainPID", "--value", serviceUnitName(home)],
    { encoding: "utf8", timeout: 1500, windowsHide: true },
  );
  const mainPid = Number((probe.stdout ?? "").trim());
  return !probe.error && probe.status === 0 && Number.isInteger(mainPid) && mainPid === process.pid;
}

/** a pid's executable for messages — /proc, Linux-only like the rest */
function pidExe(pid: number): string {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return "(executable unknown)";
  }
}

/**
 * TE-0708: SIGTERM a foreign daemon and wait for it to die. Only called on
 * a pid proven to be a teamengage daemon — it answered /health for this
 * home's token or the port's open health route — never on a recycled pid.
 */
async function stopForeignDaemon(pid: number, timeoutMs = 15_000): Promise<boolean> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return true; // already gone
  }
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
  return true;
}

/**
 * TE-0708 — a running daemon found at start. A hand-run `te daemon` keeps
 * the old report-and-exit-0. The systemd unit's main process instead stops
 * the foreign holder: `systemctl restart` must put the service on the port,
 * not report SUCCESS while an old build keeps the board. A holder that
 * survives SIGTERM fails the unit loudly, naming the pid and its exe.
 * Returns the exit code, or null when the holder is gone and the start
 * continues.
 */
async function resolveRunningDaemon(running: DaemonInfo, serviceMain: boolean): Promise<number | null> {
  if (!serviceMain) {
    process.stdout.write(`teamengaged already running at http://127.0.0.1:${running.port}\n`);
    return 0;
  }
  const exe = pidExe(running.pid);
  process.stdout.write(
    `teamengaged: stopping foreign daemon pid ${running.pid} (${exe}) — the service takes the port\n`,
  );
  if (await stopForeignDaemon(running.pid)) return null;
  process.stderr.write(
    `teamengaged: port ${running.port} is held by daemon pid ${running.pid} (${exe}), ` +
      "which ignores SIGTERM — stop it, then restart the service\n",
  );
  return 1;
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
  // TE-0757: every start step logs one timing line — the journal shows
  // which workspace and which step the start-up seconds go to
  const startMs = performance.now();
  const timed = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
    const stepStart = performance.now();
    try {
      return await fn();
    } finally {
      process.stdout.write(
        `teamengaged: timing ${name}: ${Math.round(performance.now() - stepStart)}ms\n`,
      );
    }
  };
  const home = process.env.TEAMENGAGE_HOME;
  const teDir = teHome(home);
  // TE-0757: `kill -USR2 <pid>` writes a V8 heap snapshot next to the other
  // daemon state — the memory-growth investigation takes one after hours
  // of normal work without an inspector port or a restart
  process.on("SIGUSR2", () => {
    try {
      const file = join(teDir, `heap-${Date.now()}.heapsnapshot`);
      writeHeapSnapshot(file);
      process.stdout.write(`teamengaged: heap snapshot written to ${file}\n`);
    } catch (e) {
      process.stderr.write(`teamengaged: heap snapshot failed: ${(e as Error).message}\n`);
    }
  });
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

  // TE-0708: a restart through the systemd unit must displace a foreign
  // daemon holding the port, not report SUCCESS while the old build keeps
  // the board. Detection is one probe, reused by every already-running exit.
  const serviceMain = isServiceMainProcess(home);

  // one daemon per machine: a healthy one answers /health — report and exit.
  // Checked before the workspace load so a second start stays cheap.
  let running = await runningDaemon(home);
  if (running) {
    const verdict = await resolveRunningDaemon(running, serviceMain);
    if (typeof verdict === "number") return verdict;
    running = null; // the foreign holder was stopped — the port is ours
  }

  // same-window starts both pass that check — the lock decides which proceeds
  const lockPath = join(teDir, "daemon.lock");
  let holder = acquireDaemonLock(lockPath);
  if (holder !== "acquired") {
    running = await runningDaemon(home);
    if (running) {
      const verdict = await resolveRunningDaemon(running, serviceMain);
      if (typeof verdict === "number") return verdict;
      running = null;
      holder = acquireDaemonLock(lockPath); // the displaced holder's exit frees it
    }
    if (holder !== "acquired") {
      if (serviceMain) {
        // a live pid holds the start lock but is not a verified daemon —
        // signalling it could hit a recycled pid, so the unit fails loudly
        process.stderr.write(
          holder > 0
            ? `teamengaged: another start holds the daemon lock — pid ${holder} (${pidExe(holder)}); stop it, then restart the service\n`
            : "teamengaged: the daemon lock keeps changing hands — another start is churning; restart the service\n",
        );
        return 1;
      }
      // a live `running` returned inside resolveRunningDaemon above — here
      // only the unverifiable lock holder or churn can remain
      process.stdout.write(
        holder > 0
          ? `teamengaged already running (pid ${holder}, starting up)\n`
          : `teamengaged already running\n`,
      );
      return 0;
    }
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
    const verdict = await resolveRunningDaemon(already, serviceMain);
    if (typeof verdict === "number") return verdict;
  }

  // TE-0268 (B1): load and validate the kernel's pack at start — the rules
  // described on the SE-0073 model. No module reads them from it yet, but
  // a missing or invalid pack is fatal.
  let pack: Pack;
  try {
    pack = await timed("pack", () => loadPack());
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
  // TE-0757: two phases — every workspace's index loads before any link
  // resolves, so a `links:` entry that names a workspace this daemon also
  // serves reuses its live index instead of paying a second full scan.
  const pending: { name: string; ws: LoadedWorkspace; store: PlansStore }[] = [];
  // TE-0859: the values feed both the `links:` reuse and the App directory —
  // the name is the registry spelling, the getter the store's live Index
  const knownIndexes = new Map<string, KnownWorkspaceIndex>();
  // the scans are independent — run them together so start-up waits on the
  // largest workspace, not the sum of all of them
  const loaded = await Promise.all(
    loadEntries.map(async ([name, entry]) => {
      try {
        const ws = await timed(`${name}.resolve`, () => resolveWorkspace(entry.root, { home }));
        const store = new PlansStore(ws, machine, SYSTEM_CLOCK);
        await timed(`${name}.index`, async () => {
          await store.init();
          // TE-0757: the index load's own sections — items scan, decisions,
          // document files, machine merge, derive — one line each
          for (const s of store.idx.loadSteps) {
            process.stdout.write(`teamengaged: timing ${name}.index.${s.step}: ${s.ms}ms\n`);
          }
          if (store.migrateMs !== undefined) {
            process.stdout.write(`teamengaged: timing ${name}.migrate: ${store.migrateMs}ms\n`);
          }
        });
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
        return { name, ws, store };
      } catch (e) {
        const msg = (e as Error).message;
        process.stderr.write(`teamengaged: skipping workspace '${name}': ${msg}\n`);
        ctx.loadErrors!.set(name, msg);
        return undefined;
      }
    }),
  );
  for (const entry of loaded) {
    if (entry === undefined) continue;
    pending.push(entry);
    // project indexes only — a linked load always scans every pack type,
    // so the superglobal's scope-limited index is never shared
    if (!entry.ws.superGlobal) {
      try {
        knownIndexes.set(realpathSync(entry.ws.plansDir), {
          name: entry.name,
          index: () => entry.store.idx,
          reload: () => entry.store.enqueue(() => entry.store.reindex()),
        });
      } catch {
        /* an unreadable plans dir keeps the standalone linked scan */
      }
    }
  }
  // TE-0824: document changes re-render the workspace's opener skill —
  // debounced per workspace so a burst of App edits renders once
  const openerTimers = new Map<string, NodeJS.Timeout>();
  const scheduleOpenerSync = (name: string, ws: LoadedWorkspace) => {
    const prev = openerTimers.get(name);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      openerTimers.delete(name);
      syncGeneratedOpener({ home: ctx.home, name, root: ws.root, plansDir: ws.plansDir })
        .then((r) => {
          for (const note of r.notes) ctx.bus.notify("skills", { workspace: name, message: note });
        })
        .catch((e) =>
          ctx.bus.notify("skills", {
            workspace: name,
            message: `opener skill sync failed: ${(e as Error).message}`,
          }),
        );
    }, 400);
    timer.unref();
    openerTimers.set(name, timer);
  };
  for (const { name, ws, store } of pending) {
    try {
      const links = await timed(`${name}.links`, () => LinkedWorkspaces.load(ws, home, knownIndexes));
      const watcher = new PlansWatcher(store, {
        staleAfterMs: parseDuration(ws.config.stale_after),
        onEvent: (e) => {
          if (e.kind === "documents") scheduleOpenerSync(name, ws);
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
      await timed(`${name}.watcher`, () => watcher.start());
      let overlay: OverlayTracker | undefined;
      if (ws.config.mode === "overlay") {
        overlay = new OverlayTracker(store, {
          onEvent: (e) => {
            if (e.kind === "documents") scheduleOpenerSync(name, ws);
            ctx.bus.notify("watch", { workspace: name, kind: e.kind, item: e.items?.join(","), message: e.message });
          },
        });
        await timed(`${name}.overlay`, () => overlay!.start());
      }
      const wsr: WorkspaceRuntime = { ws, store, watcher, overlay, links };
      const isSuper = ws.superGlobal === true;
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
                kind === "skills" && typeof data.message === "string" && data.message
                  ? data.message
                  : kind === "dispatch_off"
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

  // TE-0824: render every registered workspace's opener skill once at
  // start — workspaces that failed to load keep their existing folder
  // (they are still in registeredNames, the GC keep set)
  const openerTargets: OpenerWorkspaceTarget[] = [
    ...[...ctx.workspaces.entries()].map(([n, wsr]) => ({
      name: n,
      root: wsr.ws.root,
      plansDir: wsr.ws.plansDir,
    })),
    ...(ctx.superGlobal && ctx.superGlobalName
      ? [{ name: ctx.superGlobalName, root: ctx.superGlobal.ws.root, plansDir: ctx.superGlobal.ws.plansDir }]
      : []),
  ];
  try {
    const synced = await timed("generated-openers", () =>
      syncAllGeneratedOpeners({
        home: ctx.home,
        workspaces: openerTargets,
        registeredNames: [...projectEntries(registry), ...superglobalEntries(registry)].map(([n]) => n),
      }),
    );
    for (const note of synced.notes) process.stdout.write(`teamengaged: ${note}\n`);
  } catch (e) {
    process.stderr.write(`teamengaged: generated opener skills failed: ${(e as Error).message}\n`);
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
    const verdict = await resolveRunningDaemon(running, serviceMain);
    if (typeof verdict === "number") {
      // a daemon started while the workspaces loaded — close what we opened
      // (watchers/overlays hold event-loop handles), then report and exit
      for (const w of [...ctx.workspaces.values(), ...(ctx.superGlobal ? [ctx.superGlobal] : [])]) {
        await w.watcher?.close();
        await w.overlay?.close();
        await w.store.enqueue(async () => {}); // drain queued writes
      }
      return verdict;
    }
  }

  // TE-0708: under the unit the stable port must be the service's. A holder
  // from another HOME never wrote our daemon.json, so probe the port's open
  // /health for its pid and displace it the same way. A holder that does not
  // name a pid — a daemon too old to report one, or a listener that is not
  // teamengage at all — is not ours to signal; the unit fails loudly and
  // requirePort keeps startDaemon from sliding to a random port.
  if (serviceMain) {
    const portPid = await portHolderPid(preferredPort);
    if (portPid === "unknown") {
      process.stderr.write(
        `teamengaged: port ${preferredPort} is held by a process that /health cannot identify — ` +
          `find it (ss -ltnp 'sport = :${preferredPort}') and stop it, then restart the service\n`,
      );
      return 1;
    }
    if (typeof portPid === "number" && portPid !== process.pid) {
      const exe = pidExe(portPid);
      process.stdout.write(
        `teamengaged: stopping foreign daemon pid ${portPid} (${exe}) — the service takes port ${preferredPort}\n`,
      );
      if (!(await stopForeignDaemon(portPid))) {
        process.stderr.write(
          `teamengaged: port ${preferredPort} is held by daemon pid ${portPid} (${exe}), ` +
            "which ignores SIGTERM — stop it, then restart the service\n",
        );
        return 1;
      }
    }
  }

  const handle = await startDaemon({
    home,
    // stable agent URL http://127.0.0.1:4747/agent (TE_PORT overrides)
    port: preferredPort,
    requirePort: serviceMain,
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
  const worktreeCleanupSent = new Map<string, string>(); // workspace → last UTC day the worktree cleanup ran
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
      // TE-0889: worktree_cleanup report/auto — one scan per UTC day; auto
      // removes only the worktrees passing every safety check
      const cleanupMode = wsr.ws.config.worktree_cleanup;
      if (cleanupMode !== "off" && worktreeCleanupSent.get(name) !== day) {
        worktreeCleanupSent.set(name, day);
        runWorkspaceWorktreeCleanup(wsr, cleanupMode, { home: ctx.home })
          .then((report) => {
            ctx.bus.notify("worktree_cleanup", {
              workspace: name,
              message: `worktree cleanup (${cleanupMode}): ${report.rows.length} linked, ${report.rows.filter((r) => r.decision === "remove").length} removable${cleanupMode === "auto" ? `, ${report.removed} removed` : ""}`,
            });
          })
          .catch((err: Error) => ctx.bus.notify("worktree_cleanup", { workspace: name, message: `worktree cleanup failed: ${err.message}` }));
      }
    }
  }, 60_000);
  autoTimer.unref();
  process.stdout.write(
    `teamengaged ${machine} listening at ${handle.url} (${ctx.workspaces.size} workspace(s)${ctx.superGlobal ? " + superglobal" : ""})\n` +
      `agents: ${handle.url}/agent\n` +
      `teamengaged: timing total: ${Math.round(performance.now() - startMs)}ms\n` +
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

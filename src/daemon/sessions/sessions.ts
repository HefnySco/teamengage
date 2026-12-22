import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeAgentName, sessionIdMatches, type Session, type SessionFocus } from "../../core/model/session.js";
import { actorLiveness, type Liveness } from "../../core/model/actor.js";
import type { Claim } from "../../core/model/claim.js";
import { SYSTEM_CLOCK, type Clock } from "../../core/clock/clock.js";
import { loadPack } from "../../core/pack/index.js";
import { observe, observedMaxAgeMs, type ObservedValue } from "../../core/observed/observed.js";
import { ProtocolMeter, type SessionProtocolUsage } from "../../core/metrics/protocol.js";

/**
 * The rules come from the loaded pack — same convention as
 * src/core/state/machine.ts: read once at module load.
 */
const PACK = loadPack();

/**
 * Session registry (DESIGN §3 Session, §6.2). `hello(agent)` mints
 * `<agent>@<machine>#<4hex>`. Every call updates the session's last_seen;
 * claim last_seen writes are throttled to at most one per claim per 5 min so
 * activity doesn't create a commit per call.
 */
export class SessionRegistry {
  private sessions = new Map<string, Session>();
  private lastClaimWrite = new Map<string, number>();
  /**
   * Dispatch-minted sessions (TE-0206): the dispatcher marks the session ids
   * it opens in openRemoteSession. ops.claim hard-caps their claims at
   * max_issues; manual sessions are never marked and never refused.
   */
  private mintedByDispatch = new Set<string>();
  /**
   * Per-session protocol meter (TE-0358): the transports count every tool
   * call's characters in and out, plus the tools/list / guide reply size.
   * Machine-local observations — a flush point (submit, handoff, review,
   * bye) snapshots them onto an event and the meter resets.
   */
  private protocolMeters = new Map<string, ProtocolMeter>();
  /**
   * Per-session brief snapshots (TE-0356): the item version and per-section
   * digests each session's last brief send showed — a repeat read answers
   * "unchanged" or only the changed sections. In memory only: nothing lands
   * in the plans folder, and a new session always gets the full brief.
   */
  private briefSends = new Map<string, Map<string, BriefSend>>();
  /**
   * TE-0423: the records of sessions that already ended — pruned or
   * disconnected. A dead holder's claim outlives its session, and the
   * claim sweep still needs to say how the holder died: a tombstone with
   * a pid means the process went away, without one the session just went
   * silent. Bounded — sessions churn on every hello.
   */
  private ended = new Map<string, Session>();
  private static ENDED_MAX = 256;
  /**
   * TE-0004: agent session tokens (the X-TE-Session value) → session id.
   * The HTTP agent routes fill it at mint time and on the discover rebind;
   * the MCP transport reads it to borrow the session a dispatched agent
   * already owns. The entry survives the session's end on purpose — a dead
   * token then reads 'ended' (a terminal refusal), not 'unknown' (which may
   * still be rebound after a restart). A daemon restart clears it with the
   * registry; the dispatcher's orphan scan rebinds the recovered tokens
   * (TE-0219).
   * Bounded like `ended` — tokens churn on every hello.
   */
  private sessionTokens = new Map<string, string>();
  private static SESSION_TOKENS_MAX = 1024;
  /**
   * Idle limit (TE-0165): a session with no pid whose last_seen is older than
   * this many ms is not live. A session with a pid keeps the pid rule only.
   * The default is the pack's declared holder_liveness max_age (TE-0311);
   * the workspace's session_idle_after still overrides it.
   */
  idleAfterMs = observedMaxAgeMs(PACK, "holder_liveness") ?? 2 * 60 * 60_000;
  /** live-UI hook (GL-0329): fires on session start ("start") and end ("end"). */
  onChange?: (kind: "start" | "end", session: Session) => void;

  constructor(
    private machine: string,
    private claimTouchIntervalMs = 5 * 60_000,
    /** the process clock — liveness and last_seen read it, never the wall clock (TE-0310) */
    private clock: Clock = SYSTEM_CLOCK,
  ) {}

  /**
   * Register a session; returns the session record. `pid` is the local
   * client process (sent by the `te mcp` shim) — agents are local (DESIGN
   * §6.4), so its liveness tells us whether the session survived a crash.
   */
  hello(
    agent: string,
    opts: {
      pid?: number;
      tier?: Session["tier"];
      role?: Session["role"];
      model?: string;
      label?: string;
      workspace?: string;
      /** TE-0793: a focus pinned at hello/start — set_by is the new session id */
      focus?: { workspace: string; apps?: string[]; locked?: boolean };
    } = {},
  ): Session {
    const now = this.clock.iso();
    const name = normalizeAgentName(agent);
    const session: Session = {
      id: `${name}@${this.machine}#${randomBytes(2).toString("hex")}`,
      agent: name,
      machine: this.machine,
      connected_at: now,
      last_seen: now,
      ...(opts.pid ? { pid: opts.pid } : {}),
      ...(opts.tier ? { tier: opts.tier } : {}),
      ...(opts.role ? { role: opts.role } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
    };
    if (opts.focus) {
      session.focus = {
        workspace: opts.focus.workspace,
        apps: opts.focus.apps ?? [],
        ...(opts.focus.locked ? { locked: true } : {}),
        set_by: session.id,
        set_at: now,
      };
    }
    this.sessions.set(session.id, session);
    this.onChange?.("start", session);
    return session;
  }

  /**
   * TE-0793: pin or change a live session's focus. The caller decides the
   * refusal rules (a locked focus, an unregistered workspace) — this only
   * writes the record. `setBy` names who pinned it (a session id, 'human').
   */
  setFocus(
    id: string,
    focus: { workspace: string; apps?: string[]; locked?: boolean },
    setBy: string,
  ): Session | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    const next: SessionFocus = {
      workspace: focus.workspace,
      apps: focus.apps ?? [],
      ...(focus.locked ? { locked: true } : {}),
      set_by: setBy,
      set_at: this.clock.iso(),
    };
    s.focus = next;
    return s;
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /** The record of a session that already ended, if this daemon saw it (TE-0423). */
  endedSession(id: string): Session | undefined {
    return this.ended.get(id);
  }

  /** Remove a session — the record stays as a tombstone so the claim sweep can still say how it died. */
  private end(id: string): Session | undefined {
    const s = this.sessions.get(id);
    this.sessions.delete(id);
    this.mintedByDispatch.delete(id);
    this.protocolMeters.delete(id);
    this.briefSends.delete(id);
    if (s) {
      this.ended.delete(id);
      this.ended.set(id, s);
      if (this.ended.size > SessionRegistry.ENDED_MAX) {
        this.ended.delete(this.ended.keys().next().value!);
      }
    }
    return s;
  }

  /** Every live session (prunes dead pid-probed ones on the way out). */
  list(): Session[] {
    return [...this.sessions.keys()]
      .filter((id) => this.isLive(id))
      .map((id) => this.sessions.get(id)!)
      .sort((a, b) => a.connected_at.localeCompare(b.connected_at));
  }

  /**
   * The session's liveness as an observed value (TE-0311 / K3): `value`
   * is the liveness verdict, `observed_at` the heartbeat that carries it —
   * the session's last_seen for a heartbeat session, the probe moment for
   * a pid session (the probe runs at read time, so its observation is
   * always fresh). Undefined when the session is not registered — nothing
   * was ever observed. Freshness against the declared max_age
   * (holder_liveness → idleAfterMs) is the caller's derivation, made
   * through `freshness()` on the Clock.
   */
  liveness(id: string, now = this.clock.now()): ObservedValue<boolean> | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (s.pid !== undefined) {
      const alive = pidAlive(s.pid);
      if (!alive) {
        this.end(id);
      }
      return observe(alive, this.clock.iso(), id);
    }
    if (now - Date.parse(s.last_seen) > this.idleAfterMs) {
      // TE-0165: a curl session that never said bye is gone after the idle limit
      this.end(id);
      this.onChange?.("end", s);
      return observe(false, s.last_seen, id);
    }
    return observe(true, s.last_seen, id);
  }

  /**
   * A session is live while it's registered AND its client process (when
   * known) still exists. `disconnect` marks a clean end of its MCP transport;
   * a crashed or killed IDE never says goodbye, so the pid probe catches it.
   * A daemon restart empties the registry, so claims held by anything not in
   * the map are dead and rebindable on `hello`.
   */
  isLive(id: string, now = this.clock.now()): boolean {
    return this.liveness(id, now)?.value === true;
  }

  /**
   * The session's actor liveness state (TE-0385 / K4): the one derived
   * value the holder rules read — live, away or dead — over this
   * registry's own observation and the effective max_age.
   */
  actorState(id: string, now = this.clock.now()): Liveness {
    return actorLiveness(this.liveness(id, now), this.idleAfterMs, this.clock, now);
  }

  /** Mark a session dead — its transport closed (or it was replaced). */
  disconnect(id: string): void {
    const s = this.end(id);
    if (s) this.onChange?.("end", s);
  }

  /* --- Repeat-brief snapshots (TE-0356) ----------------------------------- */

  /** What a session's last brief of an item showed — undefined on a first read. */
  briefSent(sessionId: string, itemId: string): BriefSend | undefined {
    return this.briefSends.get(sessionId)?.get(itemId);
  }

  /** Record the version and section digests a brief send just showed. */
  recordBriefSend(
    sessionId: string | undefined,
    itemId: string,
    version: number,
    digests: Map<string, string>,
  ): void {
    if (!sessionId || !this.sessions.has(sessionId)) return;
    let sends = this.briefSends.get(sessionId);
    if (!sends) {
      sends = new Map();
      this.briefSends.set(sessionId, sends);
    }
    sends.set(itemId, { version, digests });
  }

  /* --- Protocol metering (TE-0358) --------------------------------------- */

  private protocolMeter(sessionId: string): ProtocolMeter {
    let m = this.protocolMeters.get(sessionId);
    if (!m) {
      m = new ProtocolMeter();
      this.protocolMeters.set(sessionId, m);
    }
    return m;
  }

  /** One handled tool call: `tool`, characters received, characters sent. */
  recordProtocolCall(sessionId: string | undefined, tool: string, charsIn: number, charsOut: number): void {
    if (!sessionId) return;
    this.protocolMeter(sessionId).recordCall(tool, charsIn, charsOut);
  }

  /** The tools/list (MCP) or protocol-guide (HTTP) reply the connection got. */
  recordProtocolToolsList(sessionId: string | undefined, chars: number): void {
    if (!sessionId) return;
    this.protocolMeter(sessionId).recordToolsList(chars);
  }

  /** Fold calls buffered before the session existed into its meter. */
  mergeProtocolMeter(sessionId: string | undefined, meter: ProtocolMeter): void {
    if (!sessionId || meter.empty) return;
    this.protocolMeter(sessionId).merge(meter);
  }

  /**
   * Read the meter and reset it — a flush point (submit, handoff, review,
   * bye) writes the snapshot onto an event; counts taken for a write that
   * fails go back with restoreProtocolUsage. Undefined when nothing was
   * observed since the last flush.
   */
  takeProtocolUsage(sessionId: string): SessionProtocolUsage | undefined {
    const m = this.protocolMeters.get(sessionId);
    if (!m || m.empty) return undefined;
    this.protocolMeters.delete(sessionId);
    const s = this.sessions.get(sessionId);
    return m.snapshot(s?.agent ?? sessionId.split("@")[0] ?? "agent", s?.role, s?.model);
  }

  /** Put a taken snapshot back — the write it was taken for failed. */
  restoreProtocolUsage(sessionId: string, usage: SessionProtocolUsage): void {
    this.protocolMeter(sessionId).mergeUsage(usage);
  }

  /**
   * Attach a client pid after registration (TE-0218): the dispatcher mints
   * the session before it can spawn the agent process, so hello carries no
   * pid — without this the idle limit reaps a quiet-but-running agent.
   * Once set, the pid probe (not last_seen) decides liveness.
   */
  attachPid(id: string, pid: number): void {
    const s = this.sessions.get(id);
    if (s) s.pid = pid;
  }

  markDispatchMinted(id: string): void {
    if (this.sessions.has(id)) this.mintedByDispatch.add(id);
  }

  /* --- Agent session tokens (TE-0004) ------------------------------------ */

  /** Record that `token` authenticates `sessionId` — the HTTP hello/start mint and the discover rebind call this. */
  bindToken(token: string, sessionId: string): void {
    this.sessionTokens.delete(token);
    this.sessionTokens.set(token, sessionId);
    while (this.sessionTokens.size > SessionRegistry.SESSION_TOKENS_MAX) {
      this.sessionTokens.delete(this.sessionTokens.keys().next().value!);
    }
  }

  /** The live session an agent token names — undefined when the token is unknown or its session ended. */
  sessionForToken(token: string): Session | undefined {
    const id = this.sessionTokens.get(token);
    if (id === undefined) return undefined;
    return this.isLive(id) ? this.sessions.get(id) : undefined;
  }

  /**
   * What a presented token resolves to: 'live' borrows the session,
   * 'ended' means the session is gone and the token is dead, 'unknown'
   * means this daemon never saw the token.
   */
  tokenState(token: string): "live" | "ended" | "unknown" {
    if (!this.sessionTokens.has(token)) return "unknown";
    return this.sessionForToken(token) ? "live" : "ended";
  }

  /** The registry's clock — daemon code reads time through it, never Date.now(). */
  now(): number {
    return this.clock.now();
  }

  isDispatchMinted(id: string): boolean {
    return this.mintedByDispatch.has(id);
  }

  /**
   * TE-0206 live capacity: a claim on this machine consumes a dispatch slot
   * only while its holder session is live AND the claim's last_seen is
   * fresher than windowMs. Adoption never refreshes last_seen, so an
   * adopted-but-idle claim goes stale and stops counting.
   */
  claimIsLiveCapacity(c: Claim, machine: string, windowMs: number, now = this.clock.now()): boolean {
    if (c.machine !== machine) return false;
    if (!this.isLive(c.holder)) return false;
    return now - Date.parse(c.last_seen) <= windowMs;
  }

  touch(id: string): void {
    const s = this.sessions.get(id);
    if (s) s.last_seen = this.clock.iso();
  }

  /**
   * Claims this agent previously held on this machine — resume after
   * reconnect/restart. Matches holders by `<agent>@<machine>(@<machine>)*#`
   * so ids minted before TE-0193 (machine part repeated) still rebind.
   */
  resumeClaims(agent: string, claims: Iterable<Claim>): Claim[] {
    return [...claims].filter((c) => sessionIdMatches(c.holder, agent, this.machine) && !c.conflicted);
  }

  /**
   * Should a claim's last_seen be persisted now? Throttled: at most one write
   * per claim per claimTouchIntervalMs.
   */
  shouldTouchClaim(item: string, now = this.clock.now()): boolean {
    const last = this.lastClaimWrite.get(item) ?? 0;
    if (now - last >= this.claimTouchIntervalMs) {
      this.lastClaimWrite.set(item, now);
      return true;
    }
    return false;
  }

  /** For tests: time source for claimTouchIntervalMs. */
  markClaimTouched(item: string, ts: number): void {
    this.lastClaimWrite.set(item, ts);
  }
}

/**
 * What one brief send showed a session (TE-0356): the item's version then,
 * and a digest per rendered section (digest key → hash).
 */
export interface BriefSend {
  version: number;
  digests: Map<string, string>;
}

/** Does a local process exist? (signal 0 probes without sending anything) */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else — still alive
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * TE-0004: the pids above `pid` in the process tree — [ppid, gppid, …],
 * nearest first. Empty when /proc is unreadable (non-Linux, gone process)
 * or the chain never reaches the root. Cycle-safe and depth-capped.
 */
export function ancestorPids(pid: number, procRoot = "/proc"): number[] {
  const out: number[] = [];
  const seen = new Set<number>([pid]);
  let cur = pid;
  for (let i = 0; i < 64; i++) {
    let status: string;
    try {
      status = readFileSync(join(procRoot, String(cur), "status"), "utf8");
    } catch {
      break;
    }
    const ppid = Number(/^PPid:\s*(\d+)$/m.exec(status)?.[1] ?? 0);
    if (!ppid || seen.has(ppid)) break;
    out.push(ppid);
    seen.add(ppid);
    cur = ppid;
  }
  return out;
}

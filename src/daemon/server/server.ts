import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { teHome } from "../../core/config/config.js";

/**
 * Daemon process and HTTP server (DESIGN §6.1). One `teamengaged` per machine:
 * binds 127.0.0.1 on a random port, writes {pid, port, token} to
 * `~/.teamengage/daemon.json` (0600). The bearer token itself lives in
 * `~/.teamengage/token` (0600) so it survives restarts. All routes except
 * /health need it. Graceful shutdown drains plugin-provided async work.
 */

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  started: string;
}

export interface DaemonHandle {
  port: number;
  token: string;
  url: string;
  app: FastifyInstance;
  close: () => Promise<void>;
  /** true when the preferred port was taken and a random one was used */
  portFallback: boolean;
}

export function daemonJsonPath(home?: string): string {
  return join(teHome(home), "daemon.json");
}

export function readDaemonInfo(home?: string): DaemonInfo | null {
  try {
    const p = daemonJsonPath(home);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Is a healthy daemon already running for this HOME? */
export async function runningDaemon(home?: string): Promise<DaemonInfo | null> {
  const info = readDaemonInfo(home);
  if (!info || !pidAlive(info.pid)) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok ? info : null;
  } catch {
    return null;
  }
}

/**
 * TE-0708: who answers /health on a port — the daemon's pid when it reports
 * one (TE-0410), "unknown" for a holder that does not name a pid (a daemon
 * too old to report it, or a non-teamengage listener), or null when the
 * port is free. Catches a holder that never wrote this home's daemon.json
 * (a daemon of another HOME).
 */
export async function portHolderPid(port: number): Promise<number | "unknown" | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    // a real teamengage /health always answers 200; any other HTTP status
    // is a listener that is not teamengage — a holder it cannot identify
    if (!res.ok) return "unknown";
    const body = (await res.json()) as { pid?: unknown };
    return typeof body.pid === "number" ? body.pid : "unknown";
  } catch (e) {
    // ECONNREFUSED means nothing listens — any other failure means a
    // listener answered the socket but not /health
    return (e as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ? null : "unknown";
  }
}

export interface StartOpts {
  home?: string;
  /** Extra route registrars (API, MCP, UI, SSE). */
  register?: (app: FastifyInstance) => void | Promise<void>;
  /** Called on shutdown — drain write queues, close watchers. */
  onShutdown?: () => Promise<void>;
  /** Preferred port (agents get a stable URL); 0/undefined = random. */
  port?: number;
  /**
   * TE-0708: fail instead of falling back to a random port when the
   * preferred port is taken — the systemd unit must hold its stable port or
   * fail loudly, never slide to a random one while a foreign daemon keeps
   * the stable one.
   */
  requirePort?: boolean;
  /** Data for /health. */
  health?: () => Record<string, unknown>;
}

function parseCookies(header: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

function tokenCookieName(port: number | undefined): string {
  return port ? `te_token_${port}` : "te_token";
}

export async function startDaemon(opts: StartOpts = {}): Promise<DaemonHandle> {
  const home = teHome(opts.home);
  mkdirSync(home, { recursive: true });
  // stable per-machine token in <te home>/token (0600): a daemon restart then
  // keeps browser sessions (te_token cookie) valid instead of logging out
  const tokenPath = join(home, "token");
  let token = "";
  try {
    token = readFileSync(tokenPath, "utf8").trim();
  } catch {
    /* first run — mint below */
  }
  if (!token) {
    token = randomBytes(24).toString("hex");
    writeFileSync(tokenPath, token);
    chmodSync(tokenPath, 0o600);
  }
  // forceCloseConnections: SSE/keep-alive clients would otherwise hold
  // server.close() open forever — SIGTERM must actually stop the daemon
  const app = Fastify({
    logger: false,
    // 64 MB: a chat transcript (JSONL, before conversion) can pass 4 MB; the
    // discussions.transcript_max_mb check in ops.capture gives the real refusal
    bodyLimit: 64 * 1024 * 1024,
    forceCloseConnections: true,
  });

  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    // the plain-HTTP agent API guards itself (loopback Host, no browser
    // Origin, per-agent session tokens) — see src/agent/http.ts
    if (/^\/agent(\/|\?|$)/.test(req.url)) return;
    const auth = req.headers.authorization;
    // browsers can't set headers on navigation/SSE — accept the same token
    // via ?token= or a te_token cookie (set by the UI once, then dropped from
    // the URL). Cookie scope ignores the port, so two daemons on 127.0.0.1
    // (live 4747, test 4848) share one cookie jar: the cookie name carries
    // the port, while legacy te_token and other te_token_<port> values stay
    // valid bearer tokens for migration. Still loopback-only.
    const q = (req.query ?? {}) as { token?: string };
    const cookies = parseCookies(req.headers.cookie ?? "");
    const cookieName = tokenCookieName(req.raw.socket.localPort);
    const cookieOk = [...cookies.entries()].some(
      ([name, value]) => value === token && (name === "te_token" || name.startsWith("te_token_")),
    );
    if (auth !== `Bearer ${token}` && q.token !== token && !cookieOk) {
      await reply.code(401).send({ error: "unauthorized" });
      return;
    }
    // a successful ?token= login — or an old-shape cookie — plants the
    // port-specific cookie so subresource requests (app.js, SSE, API)
    // authenticate without the query param and without colliding with the
    // other daemon's cookie
    if ((q.token === token || cookieOk) && cookies.get(cookieName) !== token) {
      void reply.header("set-cookie", `${cookieName}=${token}; path=/; samesite=strict; httponly`);
    }
  });

  app.get("/health", async () => ({ ok: true, ...(opts.health?.() ?? {}) }));

  if (opts.register) await opts.register(app);

  // loopback only. A fixed port gives agents a stable URL; when it's taken
  // (another daemon, e.g. a second HOME) fall back to a random one — unless
  // requirePort: the systemd unit then fails instead of hiding behind a
  // random port while the foreign holder keeps the stable one (TE-0708).
  let portFallback = false;
  try {
    await app.listen({ port: opts.port ?? 0, host: "127.0.0.1" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || !opts.port || opts.requirePort) throw e;
    portFallback = true;
    await app.listen({ port: 0, host: "127.0.0.1" });
  }
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const info: DaemonInfo = {
    pid: process.pid,
    port,
    token,
    started: new Date().toISOString(),
  };
  const infoPath = daemonJsonPath(opts.home);
  writeFileSync(infoPath, JSON.stringify(info, null, 2));
  chmodSync(infoPath, 0o600);

  const onSig = () => void close().then(() => process.exit(0));
  process.once("SIGTERM", onSig);
  process.once("SIGINT", onSig);

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    process.removeListener("SIGTERM", onSig);
    process.removeListener("SIGINT", onSig);
    await opts.onShutdown?.();
    await app.close();
    try {
      const cur = readDaemonInfo(opts.home);
      if (cur?.pid === process.pid) unlinkSync(infoPath);
    } catch {
      /* gone already */
    }
  };

  return { port, token, url: `http://127.0.0.1:${port}`, app, close, portFallback };
}

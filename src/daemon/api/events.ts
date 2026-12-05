import type { FastifyInstance, FastifyReply } from "fastify";
import type { Event } from "../../core/model/event.js";

/**
 * Live event stream (DM-0006): `GET /events` as Server-Sent Events. Every
 * committed event is pushed to all connected clients; `Last-Event-ID` resumes
 * from the in-memory replay buffer. `?replay=N` sends the last N buffered
 * events on connect (fresh page loads carry no Last-Event-ID). Event ids are
 * `machine|ts|seq`.
 */

export function eventId(e: Event): string {
  return `${e.machine}|${e.ts}|${e.seq ?? 0}`;
}

export class EventBus {
  private clients = new Set<FastifyReply>();
  /** LC1: the published event plus the envelope extras (ws/version/ids)
   *  the caller stamped on it — replayed entries keep the same extras */
  private buffer: { e: Event; extra?: Record<string, unknown> }[] = [];

  constructor(private bufferSize = 2000) {
    // heartbeat: a silent stream looks idle to NATs and proxies, and a
    // half-open socket never errors client-side — the UI then shows stale
    // data forever. A beat every 15 s keeps the connection live and gives
    // the browser a liveness signal it can supervise.
    const beat = setInterval(() => {
      for (const reply of this.clients) {
        try {
          reply.raw.write(`event: heartbeat\ndata: {}\n\n`);
        } catch {
          this.clients.delete(reply);
        }
      }
    }, 15_000);
    beat.unref();
  }

  publish(e: Event, extra?: Record<string, unknown>): void {
    const entry = { e, extra };
    this.buffer.push(entry);
    if (this.buffer.length > this.bufferSize) this.buffer.splice(0, this.buffer.length - this.bufferSize);
    for (const reply of this.clients) this.send(reply, entry);
  }

  /** Other findings/notifications the inbox should react to. */
  notify(kind: string, data: Record<string, unknown>): void {
    for (const reply of this.clients) {
      reply.raw.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  }

  private send(reply: FastifyReply, entry: { e: Event; extra?: Record<string, unknown> }): void {
    reply.raw.write(
      `id: ${eventId(entry.e)}\ndata: ${JSON.stringify({ ...entry.e, ...entry.extra })}\n\n`,
    );
  }

  /** Attach an SSE client; replays events after Last-Event-ID when given,
   *  otherwise the last `replay` buffered events when replay > 0. */
  attach(reply: FastifyReply, lastEventId?: string, replay = 0): void {
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    reply.raw.write("retry: 3000\n\n");
    if (lastEventId) {
      const i = this.buffer.findIndex((entry) => eventId(entry.e) === lastEventId);
      for (const entry of this.buffer.slice(i === -1 ? this.buffer.length : i + 1)) {
        this.send(reply, entry);
      }
    } else if (replay > 0) {
      for (const entry of this.buffer.slice(-replay)) this.send(reply, entry);
    }
    this.clients.add(reply);
    reply.raw.on("close", () => this.clients.delete(reply));
  }

  get clientCount(): number {
    return this.clients.size;
  }
}

export function registerEventRoutes(app: FastifyInstance, bus: EventBus): void {
  app.get("/events", async (req, reply) => {
    const last = req.headers["last-event-id"];
    const raw = (req.query as { replay?: string }).replay;
    const replay = raw === undefined ? 0 : Math.min(Math.max(0, parseInt(raw, 10) || 0), 500);
    bus.attach(reply, Array.isArray(last) ? last[0] : last, replay);
    return reply; // keep the connection open
  });
}

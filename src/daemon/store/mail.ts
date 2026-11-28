import { open, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * The message record (SE-0073 records list, TE-0285/T1 — DESIGN §16): the
 * human writes a message to an item's holder, the agent answers with an ack.
 * Messages live in the per-machine store beside the event log —
 * `messages/<machine>.jsonl`, append-only, each line a full record: a state
 * change is a new line with the same id, the newer record wins. Every machine
 * writes only its own file, so sync merges never conflict; reads fold every
 * machine's stream together so the human sees the whole conversation. File
 * order says nothing about recency — a create line on one machine and a
 * delivered line on another merge by state rank and timestamp, never by
 * which file was read last.
 *
 * Delivery resolves at read time to the item's CURRENT holder: a message to
 * an item with no live holder stays queued until the next claim, whoever
 * holds it then picks it up through GET /agent/mail.
 */

/** Words that make a message urgent by default (the human can override). */
export const MAIL_SAFETY_WORDS = ["stop", "pause", "halt"];

/** normal|urgent — an explicit value always wins, else the safety words decide. */
export function messagePriority(text: string, explicit?: "normal" | "urgent"): "normal" | "urgent" {
  if (explicit) return explicit;
  return new RegExp(`\\b(${MAIL_SAFETY_WORDS.join("|")})\\b`, "i").test(text)
    ? "urgent"
    : "normal";
}

export const MailVia = z.enum(["hook", "reply", "resume"]);
export type MailVia = z.infer<typeof MailVia>;

export const Message = z
  .object({
    /** M-NN — allocated across all machines' streams (max+1). */
    id: z.string().min(1),
    /** the item the message is about */
    item: z.string().min(1),
    /** the holder session at send time — informational; delivery follows the live claim */
    session: z.string().optional(),
    text: z.string().min(1),
    priority: z.enum(["normal", "urgent"]),
    /** 'human', or 'relayed by <session> for the human' */
    from: z.string().min(1),
    sent_at: z.string(),
    /** the machine that wrote this line — a state change names its writer, not the creator */
    machine: z.string(),
    state: z.enum(["queued", "delivered", "acked"]),
    delivered_via: MailVia.optional(),
    delivered_at: z.string().optional(),
    /** the session that picked the message up — it, or the item's current holder, may ack */
    delivered_to: z.string().optional(),
    ack_text: z.string().optional(),
    acked_at: z.string().optional(),
    /** TE-0289 (T5): why a queued message could not be delivered — 'cannot deliver now — <why>' */
    delivery_problem: z.string().optional(),
    /** write time of the delivery_problem line — the fold's tie-break for same-state writes */
    flagged_at: z.string().optional(),
  })
  .passthrough();
export type Message = z.infer<typeof Message>;

/** queued < delivered < acked — the state only moves forward, so rank orders lines written on different machines without trusting their clocks. */
const STATE_RANK: Record<Message["state"], number> = { queued: 0, delivered: 1, acked: 2 };

/**
 * Which of two lines for one id is newer: the further state wins, then the
 * later of that state's own timestamp (redelivery rewrites delivered_*;
 * a delivery_problem flag stamps flagged_at so it beats the send line).
 * A tie keeps the first line read — file order is deterministic, recency is
 * what decides.
 */
function newerLine(a: Message, b: Message): number {
  const rank = STATE_RANK[a.state] - STATE_RANK[b.state];
  if (rank !== 0) return rank;
  return (a.acked_at ?? a.delivered_at ?? a.flagged_at ?? a.sent_at).localeCompare(
    b.acked_at ?? b.delivered_at ?? b.flagged_at ?? b.sent_at,
  );
}

export class MailStore {
  constructor(
    private plansDir: string,
    private machine: string,
  ) {}

  private dir(): string {
    return join(this.plansDir, "messages");
  }

  private file(): string {
    return join(this.dir(), `${this.machine}.jsonl`);
  }

  /** plans-relative path of this machine's stream — for the mutation's commit. */
  relFile(): string {
    return join("messages", `${this.machine}.jsonl`);
  }

  /** Append one record line (create or state change), fsync before returning. */
  private async append(m: Message): Promise<void> {
    await mkdir(this.dir(), { recursive: true });
    const fh = await open(this.file(), "a");
    try {
      await fh.write(JSON.stringify(m) + "\n");
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  /** Every machine's stream folded by id — the newer record for an id wins, not the last line read. */
  async list(item?: string): Promise<Message[]> {
    const byId = new Map<string, Message>();
    if (existsSync(this.dir())) {
      for (const f of (await readdir(this.dir())).filter((f) => f.endsWith(".jsonl")).sort()) {
        const text = await readFile(join(this.dir(), f), "utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const m = Message.parse(JSON.parse(line));
            const prev = byId.get(m.id);
            if (!prev || newerLine(m, prev) > 0) byId.set(m.id, m);
          } catch {
            /* a truncated trailing line — skip it */
          }
        }
      }
    }
    return [...byId.values()]
      .filter((m) => item === undefined || m.item === item)
      .sort((a, b) => a.sent_at.localeCompare(b.sent_at) || a.id.localeCompare(b.id));
  }

  async get(id: string): Promise<Message | undefined> {
    return (await this.list()).find((m) => m.id === id);
  }

  /** The next free M-NN id — over every machine's records. */
  private async nextId(): Promise<string> {
    let max = 0;
    for (const m of await this.list()) {
      const n = /^M-(\d+)$/.exec(m.id)?.[1];
      if (n && Number(n) > max) max = Number(n);
    }
    return `M-${String(max + 1).padStart(2, "0")}`;
  }

  /** Queue a message. Called inside the store's write queue. */
  async send(m: {
    item: string;
    session?: string;
    text: string;
    priority: "normal" | "urgent";
    from: string;
    sent_at?: string;
  }): Promise<Message> {
    const msg: Message = {
      id: await this.nextId(),
      item: m.item,
      ...(m.session ? { session: m.session } : {}),
      text: m.text,
      priority: m.priority,
      from: m.from,
      sent_at: m.sent_at ?? new Date().toISOString(),
      machine: this.machine,
      state: "queued",
    };
    await this.append(msg);
    return msg;
  }

  /** State change on one record — appends the full updated record. */
  async update(id: string, patch: Partial<Message>): Promise<Message | undefined> {
    const cur = await this.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch, id: cur.id, machine: this.machine };
    await this.append(next);
    return next;
  }
}

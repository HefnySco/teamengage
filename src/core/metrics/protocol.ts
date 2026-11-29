/**
 * Protocol cost metering (TE-0358). The daemon sees every tool call and
 * every reply, so it can measure its own part of a session's token bill
 * with no model API: per tool, the number of calls, the characters
 * received and the characters sent — plus the size of the tools/list the
 * connection got (MCP) or the protocol guide (HTTP).
 *
 * The counts are machine-local observations kept in memory on the session
 * until a flush point (submit, handoff, review, bye) snapshots them onto
 * an event's `data.protocol` — then the meter resets so the next flush
 * counts only what happened since. `agent`, `role` and `model` ride along
 * in the snapshot: the session record is in-memory only, so the event
 * must carry whatever a later roll-up groups by.
 */

/** One tool's share of a session's protocol cost. */
export interface ProtocolToolUsage {
  calls: number;
  chars_in: number;
  chars_out: number;
}

/** The protocol cost a session burned, snapshotted onto an event's `data.protocol`. */
export interface SessionProtocolUsage {
  /** agent name of the session (`devin@box#aa` → `devin`) */
  agent: string;
  /** declared session role, when set — the metrics roll-up groups by it */
  role?: string;
  /** declared model id, when set */
  model?: string;
  /** total tool calls */
  calls: number;
  /** request characters the daemon took in */
  chars_in: number;
  /** reply characters it sent back */
  chars_out: number;
  /** per-tool breakdown, tool name → usage */
  tools: Record<string, ProtocolToolUsage>;
  /** bytes of the tools/list (MCP) or protocol-guide (HTTP) reply the connection got */
  tools_list_chars?: number;
}

/**
 * The in-memory accumulator behind one session's meter. Transports call
 * `recordCall` per handled call and `recordToolsList` for the catalog
 * reply; `snapshot` renders the stored event shape.
 */
export class ProtocolMeter {
  private perTool = new Map<string, ProtocolToolUsage>();
  calls = 0;
  chars_in = 0;
  chars_out = 0;
  tools_list_chars = 0;

  recordCall(tool: string, charsIn: number, charsOut: number): void {
    const t = this.perTool.get(tool) ?? { calls: 0, chars_in: 0, chars_out: 0 };
    t.calls += 1;
    t.chars_in += charsIn;
    t.chars_out += charsOut;
    this.perTool.set(tool, t);
    this.calls += 1;
    this.chars_in += charsIn;
    this.chars_out += charsOut;
  }

  recordToolsList(chars: number): void {
    this.tools_list_chars += chars;
    // tools/list is not a call — the totals stay clean — but it costs like
    // one, so it joins the per-tool map as a pseudo-tool for the breakdown
    // tables and the top-3 lists
    const t = this.perTool.get("tools/list") ?? { calls: 0, chars_in: 0, chars_out: 0 };
    t.calls += 1;
    t.chars_out += chars;
    this.perTool.set("tools/list", t);
  }

  get empty(): boolean {
    return this.calls === 0 && this.tools_list_chars === 0;
  }

  snapshot(agent: string, role?: string, model?: string): SessionProtocolUsage {
    return {
      agent,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      calls: this.calls,
      chars_in: this.chars_in,
      chars_out: this.chars_out,
      tools: Object.fromEntries([...this.perTool.entries()].map(([k, v]) => [k, { ...v }])),
      ...(this.tools_list_chars ? { tools_list_chars: this.tools_list_chars } : {}),
    };
  }

  /** Fold another meter in (calls buffered before the session existed). */
  merge(other: ProtocolMeter): void {
    this.calls += other.calls;
    this.chars_in += other.chars_in;
    this.chars_out += other.chars_out;
    this.tools_list_chars += other.tools_list_chars;
    for (const [tool, u] of other.perTool) {
      const t = this.perTool.get(tool) ?? { calls: 0, chars_in: 0, chars_out: 0 };
      t.calls += u.calls;
      t.chars_in += u.chars_in;
      t.chars_out += u.chars_out;
      this.perTool.set(tool, t);
    }
  }

  /** Fold a snapshot back in — a flush taken for a write that then failed. */
  mergeUsage(u: SessionProtocolUsage): void {
    this.calls += u.calls;
    this.chars_in += u.chars_in;
    this.chars_out += u.chars_out;
    this.tools_list_chars += u.tools_list_chars ?? 0;
    for (const [tool, t] of Object.entries(u.tools)) {
      const cur = this.perTool.get(tool) ?? { calls: 0, chars_in: 0, chars_out: 0 };
      cur.calls += t.calls;
      cur.chars_in += t.chars_in;
      cur.chars_out += t.chars_out;
      this.perTool.set(tool, cur);
    }
  }
}

/** Approximate tokens the protocol cost a session — characters / 4. */
export function protocolTokens(chars: number): number {
  return Math.round(chars / 4);
}

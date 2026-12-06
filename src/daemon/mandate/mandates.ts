import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { allocateId, compareIds } from "../../core/address/refs.js";
import type { Clock } from "../../core/clock/clock.js";
import {
  Mandate,
  mandateBudgetBreach,
  mandateProposalFields,
  type MandateActor,
  type MandateProposal,
} from "../../core/mandate/mandate.js";
import { ConflictError, NotFoundError } from "../../core/model/errors.js";
import { writeFileAtomicSync } from "../store/atomic.js";

/**
 * TE-0593 (DC4): the mandate store — one JSON record per mandate under
 * `<plansDir>/mandates/M-NNNN.json`, inside the synced plans repo so a
 * mandate proposed on one machine confirms on another. Synchronous on
 * purpose: mandate checks run inside the human action path and inside the
 * sync inbox read, and a mandate file is small enough that a sync read is
 * cheaper than a cache to keep coherent.
 *
 * Ids are `M-NNNN`, max+1 over the local files. The message stream also
 * uses `M-NN` ids but at two digits — the formats never collide. Two
 * machines proposing at once can mint the same id; the plans repo's git
 * merge surfaces that as a file conflict for the human, the same answer
 * every other shared record gives.
 */
export class MandateBook {
  readonly dir: string;

  constructor(
    readonly plansDir: string,
    readonly clock: Clock,
  ) {
    this.dir = join(plansDir, "mandates");
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /** Every mandate, id order. A corrupt file is skipped, never fatal —
   *  the same answer the index gives a bad item file. */
  list(): Mandate[] {
    if (!existsSync(this.dir)) return [];
    const out: Mandate[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const m = Mandate.parse(JSON.parse(readFileSync(join(this.dir, name), "utf8")));
        out.push(m);
      } catch {
        /* unreadable mandate file — skip it */
      }
    }
    return out.sort((a, b) => compareIds(a.id, b.id));
  }

  get(id: string): Mandate | undefined {
    const file = this.path(id.trim().toUpperCase());
    if (!existsSync(file)) return undefined;
    try {
      return Mandate.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      return undefined;
    }
  }

  require(id: string): Mandate {
    const m = this.get(id);
    if (!m) throw new NotFoundError(`no mandate '${id.trim().toUpperCase()}'`);
    return m;
  }

  private write(m: Mandate): void {
    writeFileAtomicSync(this.path(m.id), `${JSON.stringify(m, null, 2)}\n`);
  }

  /**
   * Store a proposal — state `proposed`, usable by nobody until the human
   * confirms. `by` is the proposer: an agent session id or "human".
   */
  propose(input: MandateProposal, by: MandateActor): Mandate {
    const fields = mandateProposalFields(input);
    const id = allocateId("M", this.list().map((m) => m.id));
    const m: Mandate = {
      id,
      ...fields,
      state: "proposed",
      runs: 0,
      cost: 0,
      created_by: by,
      created_at: this.clock.iso(),
    };
    this.write(m);
    return m;
  }

  /** proposed → active (confirmed_at starts the max_hours clock). */
  confirm(id: string): Mandate {
    const m = this.require(id);
    if (m.state === "active") return m;
    if (m.state !== "proposed") {
      throw new ConflictError(`mandate ${m.id} is ${m.state} — only a proposed mandate confirms`);
    }
    const next = { ...m, state: "active" as const, confirmed_at: this.clock.iso() };
    this.write(next);
    return next;
  }

  /** active → paused — mandated actions refuse while paused. */
  pause(id: string): Mandate {
    const m = this.require(id);
    if (m.state === "paused") return m;
    if (m.state !== "active") {
      throw new ConflictError(`mandate ${m.id} is ${m.state} — only an active mandate pauses`);
    }
    const next = { ...m, state: "paused" as const };
    this.write(next);
    return next;
  }

  /** paused → active — the mirror of pause. */
  resume(id: string): Mandate {
    const m = this.require(id);
    if (m.state === "active") return m;
    if (m.state !== "paused") {
      throw new ConflictError(`mandate ${m.id} is ${m.state} — only a paused mandate resumes`);
    }
    const next = { ...m, state: "active" as const };
    this.write(next);
    return next;
  }

  /** Any live state → ended. `reason` is the human's note; a budget stop
   *  writes its own through recordUse. */
  end(id: string, reason?: string): Mandate {
    const m = this.require(id);
    if (m.state === "ended") return m;
    const next = {
      ...m,
      state: "ended" as const,
      ended_at: this.clock.iso(),
      ended_reason: reason?.trim() || "ended by the human",
      notice: undefined,
    };
    this.write(next);
    return next;
  }

  /** Clear the inbox notice a budget stop (or any auto-end) posted. */
  ack(id: string): Mandate {
    const m = this.require(id);
    if (m.notice === undefined) return m;
    const next = { ...m, notice: undefined };
    this.write(next);
    return next;
  }

  /**
   * The budget stop found before a use: an active mandate whose cap is
   * already crossed (max_hours ran out between actions, say) ends here —
   * the same write recordUse makes when a use crosses the cap, minus the
   * use count. The caller refuses the action naming the mandate.
   */
  budgetEnd(id: string, breach: string): Mandate {
    const m = this.require(id);
    if (m.state !== "active") return m;
    return this.endByBudget(m, breach);
  }

  private endByBudget(m: Mandate, breach: string): Mandate {
    const next: Mandate = {
      ...m,
      state: "ended",
      ended_at: this.clock.iso(),
      ended_reason: `budget: ${breach}`,
      notice: `mandate ${m.id} ended — ${breach}`,
    };
    this.write(next);
    return next;
  }

  /**
   * Count one mandated action. When the write crosses a budget cap the
   * mandate ends in the same write — `ended` carries the breach reason the
   * caller posts to the inbox, and `notice` holds the one inbox line.
   */
  recordUse(
    id: string,
    use: { item: string; action: string; cost?: number },
  ): { mandate: Mandate; ended: string | null } {
    const m = this.require(id);
    if (m.state !== "active") {
      throw new ConflictError(`mandate ${m.id} is ${m.state} — it cannot record a use`);
    }
    const next: Mandate = {
      ...m,
      runs: m.runs + 1,
      cost: m.cost + (use.cost ?? 0),
    };
    const breach = mandateBudgetBreach(next, this.clock.now());
    if (breach !== null) {
      return { mandate: this.endByBudget(next, breach), ended: breach };
    }
    this.write(next);
    return { mandate: next, ended: null };
  }

  /** Mandates the inbox carries: a proposal waiting on the human, or an
   *  auto-end notice not yet acknowledged. */
  inboxMandates(): Mandate[] {
    return this.list().filter((m) => m.state === "proposed" || m.notice !== undefined);
  }
}


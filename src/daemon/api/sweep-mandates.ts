import type { WorkspaceRuntime } from "../server/context.js";
import type { Clock } from "../../core/clock/clock.js";
import { MANDATE_STATE_PROPOSED } from "../../core/mandate/mandate.js";
import { MandateBook } from "../mandate/mandates.js";

/**
 * TE-0779: a proposed mandate waits in the inbox for the human's confirm —
 * one still proposed after `mandate_proposal_expire_days` ends itself with
 * ended_reason 'proposal expired' and one `mandate_expire` event. It
 * leaves the inbox (inboxMandates reads live state) but keeps its record
 * under mandates/. Active, paused and ended mandates are not touched:
 * only a proposal ages out, measured from created_at.
 */
export async function sweepProposedMandates(
  wsr: WorkspaceRuntime,
  clock: Clock,
): Promise<string[]> {
  const days = wsr.ws.config.mandate_proposal_expire_days;
  const cutoff = clock.now() - days * 86_400_000;
  const book = new MandateBook(wsr.ws.plansDir, clock);
  const expired: string[] = [];
  for (const m of book.list()) {
    if (m.state !== MANDATE_STATE_PROPOSED) continue;
    const at = Date.parse(m.created_at);
    if (!Number.isFinite(at) || at > cutoff) continue;
    // re-read before the write — a confirm that landed since list() wins
    if (book.get(m.id)?.state !== MANDATE_STATE_PROPOSED) continue;
    book.end(m.id, "proposal expired");
    await wsr.store.logEvent({
      ts: clock.iso(),
      actor: "daemon",
      session: "daemon",
      action: "mandate_expire",
      note: `${m.id} expired — proposal expired`,
      data: {
        mandate: m.id,
        created_at: m.created_at,
        expired_at: clock.iso(),
        reason: "proposal expired",
      },
    });
    expired.push(m.id);
  }
  return expired;
}

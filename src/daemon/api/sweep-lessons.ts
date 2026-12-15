import type { WorkspaceRuntime } from "../server/context.js";
import type { Clock } from "../../core/clock/clock.js";
import { expirePendingLesson, pendingLessons } from "../../core/files/lessons.js";
import { sweepProposedMandates } from "./sweep-mandates.js";

/**
 * TE-0775: a pending lesson proposal waits for the human's OK — one
 * nobody repeats for `lesson_pending_expire_days` is marked expired. It
 * leaves the pending list and the inbox, stays in `.pending.json` with
 * its reason and time (`te memory list --all`), and revives through
 * `te memory revive`. A repeat refreshes the candidate's `at`, so the
 * clock always reads the newest sighting or near-duplicate merge. One
 * `lesson_expire` event per expiry.
 */
export async function sweepPendingLessons(
  wsr: WorkspaceRuntime,
  clock: Clock,
): Promise<{ n: number; domain: string }[]> {
  const days = wsr.ws.config.lesson_pending_expire_days;
  const cutoff = clock.now() - days * 86_400_000;
  const expired: { n: number; domain: string }[] = [];
  for (const p of await pendingLessons(wsr.ws.plansDir)) {
    const at = Date.parse(p.at);
    if (!Number.isFinite(at) || at > cutoff) continue;
    const reason = `no repeat for ${days} day${days === 1 ? "" : "s"}`;
    const done = await expirePendingLesson(wsr.ws.plansDir, p.n, reason, clock.iso());
    if (!done) continue;
    await wsr.store.logEvent({
      ts: clock.iso(),
      actor: "daemon",
      session: "daemon",
      action: "lesson_expire",
      note: `#${p.domain} lesson candidate #${p.n} expired — ${reason}`,
      data: { n: p.n, domain: p.domain, at: p.at, expired_at: done.expired_at, reason },
    });
    expired.push({ n: p.n, domain: p.domain });
  }
  // TE-0779: proposed mandates past mandate_proposal_expire_days end on the
  // same sweep — this is the daemon's one periodic inbox-expiry entry
  await sweepProposedMandates(wsr, clock);
  return expired;
}

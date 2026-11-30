import { lessonShownKey, type LessonShownValue } from "../observed/lesson_shown.js";
import type { ObservedValue } from "../observed/observed.js";
import { rollUp, type ItemMetrics } from "./metrics.js";

/**
 * Lesson use for `te metrics` (TE-0429): one row per live lesson — how
 * many briefs showed it (one count per session), when one last showed
 * it, and the bounce rate of the items those briefs were for. Pure:
 * the caller hands it the live lesson refs, the local shown counters
 * and the per-item event stats. A shown record whose lesson line was
 * dropped since stays out — the table reports live lessons only.
 */

export interface LessonUseRow {
  /** `#domain:n` — the same ref lessons_used and the stale_lesson finding use */
  ref: string;
  /** briefs that showed the line (one per session) — 0 when never shown */
  shown: number;
  /** the newest showing's stamp (YYYY-MM-DD) — undefined when never shown */
  last_shown?: string;
  /** items a showing brief was for */
  items: number;
  /** bounces / review_rounds over those items — undefined when none submitted */
  bounce_rate?: number;
}

export function deriveLessonUse(
  liveRefs: string[],
  shown: Map<string, ObservedValue<LessonShownValue>>,
  stats: Map<string, ItemMetrics>,
): LessonUseRow[] {
  const rows = liveRefs.map((ref) => {
    const obs = shown.get(lessonShownKey(ref));
    const items = obs?.value.items ?? [];
    const r = rollUp(
      items.map((id) => stats.get(id)).filter((m): m is ItemMetrics => m !== undefined),
    );
    return {
      ref,
      shown: obs?.value.shown ?? 0,
      ...(obs?.observed_at !== undefined ? { last_shown: obs.observed_at.slice(0, 10) } : {}),
      items: items.length,
      bounce_rate: r.bounce_rate,
    };
  });
  // the unused lessons first — the table answers "which lessons nobody sees"
  rows.sort(
    (a, b) =>
      a.shown - b.shown ||
      (a.last_shown ?? "").localeCompare(b.last_shown ?? "") ||
      a.ref.localeCompare(b.ref),
  );
  return rows;
}

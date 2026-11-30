import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { teHome } from "../config/config.js";
import { observe, type ObservedValue } from "./observed.js";

/**
 * Lesson use (TE-0429): which lesson lines a brief showed to which
 * session. Machine-local observed state — it lives under
 * ~/.teamengage/observed/<ws>/lesson_shown/, never under the plans dir,
 * so te sync can never carry it. It is not a pack-declared observed
 * name: the value is a rolling counter, not a sighting bounded by
 * max_age — freshness does not apply. The file keeps the ObservedValue
 * envelope ({value, observed_at, source}) so it reads like the declared
 * store's records: observed_at is the last shown stamp.
 *
 * A lesson's key is `<domain>#<n>` — the 1-based `- ` line index of
 * lessons/<domain>.md, the same `n` a `#domain:n` ref resolves on.
 */

/** The stored counters of one lesson ref. */
export const LessonShownValue = z.object({
  /** briefs that showed the line — at most one count per session */
  shown: z.number().int().min(0),
  /** the session ids already counted — the dedup a repeat brief reads */
  sessions: z.array(z.string()),
  /** the item ids a showing brief was for — the metrics bounce join */
  items: z.array(z.string()),
});
export type LessonShownValue = z.infer<typeof LessonShownValue>;

const LessonShownFile = z.object({
  value: LessonShownValue,
  observed_at: z.string(),
  source: z.string().optional(),
});

/** The `#domain:n` ref a store key reports — `teamengage#3` → `#teamengage:3`. */
export function lessonShownRef(key: string): string {
  const i = key.lastIndexOf("#");
  return i === -1 ? `#${key}` : `#${key.slice(0, i)}:${key.slice(i + 1)}`;
}

/** The store key a `#domain:n` ref maps to — `#teamengage:3` → `teamengage#3`. */
export function lessonShownKey(ref: string): string {
  const bare = ref.replace(/^#/, "");
  const i = bare.lastIndexOf(":");
  return i === -1 ? bare : `${bare.slice(0, i)}#${bare.slice(i + 1)}`;
}

/**
 * Which of the brief's ranked lessons actually printed in `replyText` —
 * the lines shareLines kept (`  - <line> (<reason>)` each). A folded
 * `… (N more)` tail or a diff reply that reprints no lesson block shows
 * none.
 */
export function lessonRefsShown(
  entries: { ref: string; line: string }[],
  replyText: string,
): string[] {
  return entries.filter((l) => replyText.includes(`  - ${l.line} (`)).map((l) => l.ref);
}

export class LessonShownStore {
  constructor(
    private opts: {
      /** workspace name — scopes the local dir */
      workspace: string;
      home?: string;
      clock?: Clock;
    },
  ) {}

  private clock(): Clock {
    return this.opts.clock ?? SYSTEM_CLOCK;
  }

  /** The directory the counters persist to — always the local side. */
  dir(): string {
    return join(teHome(this.opts.home), "observed", this.opts.workspace, "lesson_shown");
  }

  private pathFor(key: string): string {
    return join(this.dir(), `${key}.json`);
  }

  /** The stored counters of one lesson — undefined when absent or corrupt. */
  get(key: string): ObservedValue<LessonShownValue> | undefined {
    const path = this.pathFor(key);
    if (!existsSync(path)) return undefined;
    try {
      const parsed = LessonShownFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Count one brief showing `key` to `session` on `item`. A session that
   * already counted adds no `shown` — it only refreshes the stamp and
   * joins the item it saw the lesson on this time.
   */
  record(key: string, session: string, item: string): ObservedValue<LessonShownValue> {
    const cur = this.get(key)?.value;
    const items = cur && !cur.items.includes(item) ? [...cur.items, item] : (cur?.items ?? [item]);
    const value: LessonShownValue =
      cur === undefined || !cur.sessions.includes(session)
        ? {
            shown: (cur?.shown ?? 0) + 1,
            sessions: [...(cur?.sessions ?? []), session],
            items,
          }
        : { ...cur, items };
    const obs = observe(value, this.clock().iso(), session);
    mkdirSync(this.dir(), { recursive: true });
    writeFileSync(this.pathFor(key), JSON.stringify(obs, null, 2) + "\n");
    return obs;
  }

  /** Every stored counter, keyed by lesson key (`<domain>#<n>`). */
  list(): Map<string, ObservedValue<LessonShownValue>> {
    const out = new Map<string, ObservedValue<LessonShownValue>>();
    const dir = this.dir();
    if (!existsSync(dir)) return out;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const obs = this.get(f.slice(0, -5));
      if (obs) out.set(f.slice(0, -5), obs);
    }
    return out;
  }
}

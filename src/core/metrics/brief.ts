import type { IndexedItem } from "../index/index.js";
import type { Pack } from "../pack/load.js";
import { metaTitleText } from "../model/item.js";
import { digestOfItem } from "../index/context.js";
import { digestCanonical } from "../files/records.js";

/**
 * TE-0436: the done-item brief size ledger. This is an item-owned estimate,
 * not a replay of one ranked brief: context rows depend on the item that
 * asks, so they are deliberately outside both sides. `before` counts the
 * source text plus the item record sections the legacy brief carried;
 * `after` counts the digest, acceptance and the history pointer the
 * compressed brief carries. Items without a digest cost the same on both
 * sides, which keeps the aggregate honest.
 */

export interface DoneBriefCharRow {
  id: string;
  title: string;
  digest: boolean;
  before_chars: number;
  after_chars: number;
  saved_chars: number;
}

export interface DoneBriefChars {
  done_items: number;
  with_digest: number;
  before_chars: number;
  after_chars: number;
  saved_chars: number;
  items: DoneBriefCharRow[];
}

const chars = (text: string | undefined) => (text ? text.length + 1 : 0);

/** The `## Acceptance` body of an overlay source — no dependency on the MCP renderer. */
function acceptanceInSource(text: string | undefined): string {
  if (!text) return "";
  const out: string[] = [];
  let inside = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1];
    if (heading !== undefined) {
      inside = heading.toLowerCase() === "acceptance";
      continue;
    }
    if (inside) out.push(line);
  }
  return out.join("\n").trim();
}

function digestLineOf(item: IndexedItem, pack?: Pack): string | undefined {
  const fields = digestOfItem(item, pack);
  if (!fields) return undefined;
  try {
    return digestCanonical(fields).line;
  } catch {
    return undefined;
  }
}

/** One done item's estimated brief cost before and after its digest. */
export function doneBriefCharRow(
  item: IndexedItem,
  sourceText?: string,
  pack?: Pack,
): DoneBriefCharRow {
  const header = `${item.meta.id} ${item.meta.status} "${metaTitleText(item.meta)}" v${item.meta.version}\n`;
  const digestLine = digestLineOf(item, pack);
  const recordChars = item.sections
    .filter((s) => s.heading.toLowerCase() !== "digest")
    .reduce((n, s) => n + chars(s.body), 0);
  const before = header.length + chars(sourceText) + recordChars;
  if (!digestLine) {
    return {
      id: item.meta.id,
      title: metaTitleText(item.meta),
      digest: false,
      before_chars: before,
      after_chars: before,
      saved_chars: 0,
    };
  }
  const acceptance =
    item.sections.find((s) => s.heading.toLowerCase() === "acceptance")?.body.trim() ||
    acceptanceInSource(sourceText);
  // 80 covers the history pointer line; acceptance and the digest carry labels.
  const after = header.length + chars(`digest:\n${digestLine}`) + chars(acceptance) + 80;
  return {
    id: item.meta.id,
    title: metaTitleText(item.meta),
    digest: true,
    before_chars: before,
    after_chars: after,
    saved_chars: before - after,
  };
}

/** Aggregate the ledger over the workspace's done items. */
export function deriveDoneBriefChars(
  rows: { item: IndexedItem; sourceText?: string; pack?: Pack }[],
): DoneBriefChars {
  const items = rows
    .map((r) => doneBriefCharRow(r.item, r.sourceText, r.pack))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    done_items: items.length,
    with_digest: items.filter((r) => r.digest).length,
    before_chars: items.reduce((n, r) => n + r.before_chars, 0),
    after_chars: items.reduce((n, r) => n + r.after_chars, 0),
    saved_chars: items.reduce((n, r) => n + r.saved_chars, 0),
    items,
  };
}

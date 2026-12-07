// TE-0638 — the one selector-filter control and its grammar. The dispatch
// console's filter bar and the mandate form's scope field are the same
// control: bare id-pattern tokens become removable chips, everything else
// (#domains, plan:/in: targets, :status suffixes, -exclusions) stays in the
// SmartSearch text field with the caller's suggestion grammar. The pure
// helpers moved here from app.js unchanged; FilterEditor is the mounted
// half. Import-safe in node tests like the rest of the kit.
import { html } from "./html.js";
import { SmartSearch } from "./search.js";

// the selector text splits into two draft fields: bare positive id patterns
// (TE-0001, SE-01xx) become removable chips; everything else — #domains,
// plan:/in: targets, :status suffixes, -exclusions — stays in the text field.
export const FILTER_SEP = /[\s,]+/;
// chip-eligible: only id-pattern characters and no '-'/'#'/':'/'plan' opener
export const isChipToken = (t) => /^[A-Za-z0-9*?_-]+$/.test(t) && !t.startsWith("-");
export const isPlanOpener = (t) => {
  const b = t.startsWith("-") ? t.slice(1).toLowerCase() : t.toLowerCase();
  return b === "plan" || b === "plan:" || b === "in:";
};
export const splitFilter = (raw) => {
  const words = (raw ?? "").split(FILTER_SEP).filter(Boolean);
  const chips = [];
  const rest = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (isPlanOpener(w)) {
      rest.push(w);
      if (i + 1 < words.length) rest.push(words[++i]);
      continue;
    }
    (isChipToken(w) ? chips : rest).push(w);
  }
  return { chips, text: rest.join(" ") };
};
export const composeFilter = (chips, text) =>
  [...new Set(chips), ...(text ?? "").split(FILTER_SEP).filter(Boolean)].join(", ");
// same filter through the same split always lands on one canonical string —
// the dirty check compares canonical forms, not the user's keystrokes
export const canonicalFilter = (raw) => {
  const s = splitFilter(raw);
  return composeFilter(s.chips, s.text);
};

/**
 * A suggestion pick against a {chips, text} draft: a chip token becomes a
 * filter chip (deduped, case-insensitive), anything else — an 'asText'
 * plan id, a keyword — stays in the text. `apply` receives the next draft.
 */
export const pickFilterToken = (insert, tok, item, cur, apply) => {
  const rest = cur.text.slice(0, cur.text.length - tok.length);
  const clean = insert.trim();
  if (isChipToken(clean) && !item?.asText) {
    const chips = cur.chips.some((c) => c.toUpperCase() === clean.toUpperCase())
      ? cur.chips
      : [...cur.chips, clean];
    apply({ chips, text: rest });
  } else {
    apply({ chips: cur.chips, text: rest + insert + " " });
  }
};

/**
 * The mounted half: the chip row plus the SmartSearch text field. `chips`
 * and `text` are the draft halves; `onChips`/`onText` report each half's
 * change, `onPick` is the caller's pickFilterToken-bound handler, `suggest`
 * its suggestion grammar and `onEnter` the Enter-with-closed-dropdown hook
 * (the dispatch console's Apply). Every other prop forwards to the input.
 */
export const FilterEditor = ({
  chips,
  text,
  onChips,
  onText,
  onPick,
  suggest,
  onEnter,
  placeholder,
  ariaLabel,
  inputClass = "of-ftext",
  wrapStyle,
}) => html`
  <div class="of-fbar">
    ${chips.map(
      (c) => html`<span class="filter-chip" key=${c}>${c}<button
          type="button" class="filter-chip-x" title=${`remove ${c} from the filter`}
          onClick=${() => onChips(chips.filter((x) => x !== c))}>×</button></span>`,
    )}
    <${SmartSearch} bare
      query=${text}
      onQuery=${onText}
      suggest=${suggest}
      onPick=${onPick}
      onEnter=${onEnter}
      class=${inputClass}
      placeholder=${placeholder}
      aria-label=${ariaLabel}
      wrapStyle=${wrapStyle}
    />
  </div>`;

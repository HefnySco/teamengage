// The star control, moved out of app.js: the ★ flips through the bootstrap
// colours; undefined means unstarred. Optimistic — the shared store shows
// the new colour before the write answers; a failure rolls the row back
// and toasts (TE-0567).
import { html } from "./html.js";
import { post } from "./net.js";
import { itemStore } from "../store.js";
import { toast } from "../dialogs.js";
import { tt } from "../i18n.js";

export const StarIcon = ({ filled }) => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    ${filled
      ? html`<path d="M3.612 15.443c-.386.198-.824-.149-.746-.592l.83-4.73L.173 6.765c-.329-.314-.158-.888.283-.95l4.898-.696L7.538.792c.197-.39.73-.39.927 0l2.184 4.327 4.898.696c.441.062.612.636.282.95l-3.522 3.356.83 4.73c.078.443-.36.79-.746.592L8 13.187l-4.389 2.256z"/>`
      : html`<path d="M2.866 14.85c-.078.444.36.791.746.593l4.39-2.256 4.389 2.256c.386.198.824-.149.746-.592l-.83-4.73 3.522-3.356c.33-.314.16-.888-.282-.95l-4.898-.696L8.465.792a.513.513 0 0 0-.927 0L5.354 5.12l-4.898.696c-.441.062-.612.636-.283.95l3.523 3.356-.83 4.73zm4.905-2.767-3.686 1.894.694-3.957a.56.56 0 0 0-.163-.505L1.71 6.745l4.052-.576a.53.53 0 0 0 .393-.288L8 2.223l1.847 3.658a.53.53 0 0 0 .393.288l4.052.575-2.906 2.77a.56.56 0 0 0-.163.506l.694 3.957-3.686-1.894a.5.5 0 0 0-.461 0z"/>`}
  </svg>`;

// the ★ flips through the bootstrap colours; undefined means unstarred
const STAR_CYCLE = ["yellow", "red", "green", "blue"];
export const STAR_TEXT = { yellow: "text-warning", red: "text-danger", green: "text-success", blue: "text-primary" };
export const nextStarColor = (c) => STAR_CYCLE[STAR_CYCLE.indexOf(c) + 1]; // unset → yellow; blue → undefined (unstar)
// a ★ flips none → yellow → red → green → blue → none — every list.
const toggleStar = async (i) => {
  const next = nextStarColor(i.star_color);
  const undo = itemStore.update(i.id, { star_color: next ?? null });
  try {
    itemStore.applyWrite(await post(`/api/items/${i.id}/${next ? "star" : "unstar"}`, next ? { color: next } : {}));
  } catch (e) {
    undo();
    toast(tt`${i.id}: ${e.message}`);
  }
};
// always rendered — the empty star holds the slot so rows stay aligned
export const StarBtn = ({ i }) => html`
  <button class="icon-btn ${i.star_color ? `on ${STAR_TEXT[i.star_color]}` : ""}"
    title=${i.star_color ? `starred ${i.star_color} — click to flip, ends on unstar` : "star — bookmark this task"}
    onClick=${(e) => {
      e.stopPropagation(); // don't open the item
      toggleStar(i);
    }}><${StarIcon} filled=${Boolean(i.star_color)} /></button>`;
